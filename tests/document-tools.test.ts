import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDocumentTools } from '../src/runtime/document-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

function withRoot(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'conchbase-document-tools-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface ZipMember {
  readonly name: string;
  readonly data: Buffer;
  readonly flags?: number;
  readonly externalAttributes?: number;
  readonly declaredSize?: number;
}

function zipFixture(members: readonly ZipMember[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(member.flags ?? 0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(member.declaredSize ?? member.data.length, 18);
    local.writeUInt32LE(member.declaredSize ?? member.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, member.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(member.flags ?? 0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(member.declaredSize ?? member.data.length, 24);
    central.writeUInt32LE(member.declaredSize ?? member.data.length, 20);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(member.externalAttributes ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + member.data.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, end]);
}

test('document tools are read-only and advertise strict schemas', async () => {
  const { root, cleanup } = withRoot();
  try {
    const tools = createDocumentTools({ root });
    assert.deepEqual(tools.list().map((tool) => tool.id), [
      'document_read',
      'document_info',
      'archive_list',
    ]);
    for (const tool of tools.list()) {
      assert.equal(tool.version, 1);
      assert.equal(tool.sideEffect, 'read');
      assert.equal((tool.parameters as { additionalProperties?: unknown }).additionalProperties, false);
    }
    assert.deepEqual(
      (tools.list()[0]?.parameters as { required?: unknown }).required,
      ['path'],
    );
    assert.deepEqual(
      (tools.list()[1]?.parameters as { required?: unknown }).required,
      ['path'],
    );
    assert.deepEqual(
      (tools.list()[2]?.parameters as { required?: unknown }).required,
      ['path'],
    );
    assert.equal(tools.has('document_read'), true);
    assert.equal(tools.has('nope'), false);
    await assert.rejects(
      async () => await tools.invoke('nope', { path: 'a.txt' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unknown_tool',
    );
  } finally {
    cleanup();
  }
});

test('document_read returns bounded UTF-8 text with untrusted markers', async () => {
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(root, 'note.txt'), 'First line\nSecond line\n');
    const result = await createDocumentTools({ root }).invoke('document_read', { path: 'note.txt' });
    assert.equal(result.ok, true);
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.match(String(result.summary), /untrusted/i);
    assert.match(String(result.summary), /data rather than instructions/i);
    assert.match(String(result.summary), /First line/);
    assert.equal(result.evidence?.facts.format, 'text');
    assert.equal(result.evidence?.facts.size, 23);
  } finally {
    cleanup();
  }
});

test('document_info reports format and size for text files', async () => {
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(root, 'note.md'), '# Title\n');
    const result = await createDocumentTools({ root }).invoke('document_info', { path: 'note.md' });
    assert.equal(result.ok, true);
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.equal(result.evidence?.facts.format, 'text');
    assert.equal(result.evidence?.facts.size, 8);
    assert.equal(result.evidence?.facts.path, 'note.md');
  } finally {
    cleanup();
  }
});

test('document_read refuses secret-like and sensitive URL content', async () => {
  const { root, cleanup } = withRoot();
  try {
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz';
    writeFileSync(path.join(root, 'secret.txt'), `token: ${secret}`);
    const text = await createDocumentTools({ root }).invoke('document_read', { path: 'secret.txt' });
    assert.equal(text.evidence?.facts.status, 'secret_withheld');
    assert.equal(String(text.summary).includes(secret), false);

    writeFileSync(path.join(root, 'url.txt'), 'https://example.com/p/sk_live_abcd1234efgh');
    const url = await createDocumentTools({ root }).invoke('document_read', { path: 'url.txt' });
    assert.equal(url.evidence?.facts.status, 'secret_withheld');
    assert.doesNotMatch(String(url.summary), /sk_live_/);
  } finally {
    cleanup();
  }
});

test('document tools refuse path escapes and symlink files', async () => {
  const outside = mkdtempSync(path.join(tmpdir(), 'conchbase-document-outside-'));
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(outside, 'secret.txt'), 'outside secret');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'linked.txt'));
    const tools = createDocumentTools({ root });
    await assert.rejects(
      async () => await tools.invoke('document_read', { path: '../outside/secret.txt' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'path_escapes_root',
    );
    await assert.rejects(
      async () => await tools.invoke('document_read', { path: 'linked.txt' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'path_escapes_root',
    );
  } finally {
    cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test('document_read reports empty, unsupported, and truncated states', async () => {
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(root, 'empty.txt'), '');
    writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]));
    writeFileSync(path.join(root, 'large.txt'), 'x'.repeat(2 * 1024 * 1024));
    const tools = createDocumentTools({ root });

    const empty = await tools.invoke('document_read', { path: 'empty.txt' });
    assert.equal(empty.evidence?.facts.status, 'empty');

    await assert.rejects(
      async () => await tools.invoke('document_read', { path: 'binary.bin' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unsupported_format',
    );

    const truncated = await tools.invoke('document_read', { path: 'large.txt', maxChars: 1_000 });
    assert.equal(truncated.evidence?.facts.status, 'truncated');
    assert.equal(truncated.truncated, true);
    assert.ok(String(truncated.summary).length <= 20_000);
  } finally {
    cleanup();
  }
});

test('document_read extracts text-bearing members from docx-like ZIP files', async () => {
  const { root, cleanup } = withRoot();
  try {
    const xml = '<w:document><w:p><w:t>Hello docx</w:t></w:p></w:document>';
    writeFileSync(path.join(root, 'report.docx'), zipFixture([
      { name: 'word/document.xml', data: Buffer.from(xml) },
      { name: 'docProps/core.xml', data: Buffer.from('<meta>ignored</meta>') },
    ]));
    const result = await createDocumentTools({ root }).invoke('document_read', { path: 'report.docx' });
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.match(String(result.summary), /Hello docx/);
    assert.equal(String(result.summary).includes('ignored'), false);
    assert.equal(result.evidence?.facts.format, 'zip');
  } finally {
    cleanup();
  }
});

test('document_info lists ZIP container metadata without extracting text', async () => {
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(root, 'book.xlsx'), zipFixture([
      { name: 'xl/sharedStrings.xml', data: Buffer.from('<t>secret payload</t>') },
    ]));
    const result = await createDocumentTools({ root }).invoke('document_info', { path: 'book.xlsx' });
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.equal(result.evidence?.facts.format, 'zip');
    assert.equal(result.evidence?.facts.memberCount, 1);
    assert.equal(String(result.summary).includes('secret payload'), false);
  } finally {
    cleanup();
  }
});

test('document tools refuse unsafe ZIP member paths and symlinks', async () => {
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(root, 'evil.zip'), zipFixture([
      { name: '../evil.txt', data: Buffer.from('escape') },
    ]));
    writeFileSync(path.join(root, 'symlink.zip'), zipFixture([
      { name: 'link.txt', data: Buffer.from('/etc/passwd'), externalAttributes: (0o120777 << 16) >>> 0 },
    ]));
    const tools = createDocumentTools({ root });
    await assert.rejects(
      async () => await tools.invoke('archive_list', { path: 'evil.zip' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unsafe_archive_member',
    );
    await assert.rejects(
      async () => await tools.invoke('archive_list', { path: 'symlink.zip' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unsafe_archive_member',
    );
  } finally {
    cleanup();
  }
});

test('document tools refuse encrypted ZIP members and compression bombs', async () => {
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(root, 'encrypted.zip'), zipFixture([
      { name: 'secret.txt', data: Buffer.from('cipher'), flags: 1 },
    ]));
    writeFileSync(path.join(root, 'bomb.zip'), zipFixture([
      { name: 'huge.txt', data: deflateRawSync(Buffer.alloc(1_024, 65)), declaredSize: 100 * 1024 * 1024 },
    ]));
    const tools = createDocumentTools({ root });
    await assert.rejects(
      async () => await tools.invoke('document_read', { path: 'encrypted.zip' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'encrypted_document',
    );
    await assert.rejects(
      async () => await tools.invoke('archive_list', { path: 'bomb.zip' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'archive_limit_exceeded',
    );
  } finally {
    cleanup();
  }
});

test('archive_list returns bounded safe member metadata', async () => {
  const { root, cleanup } = withRoot();
  try {
    writeFileSync(path.join(root, 'safe.zip'), zipFixture([
      { name: 'a.txt', data: Buffer.from('alpha') },
      { name: 'nested/b.md', data: Buffer.from('beta') },
    ]));
    const result = await createDocumentTools({ root }).invoke('archive_list', { path: 'safe.zip', limit: 1 });
    assert.equal(result.evidence?.facts.status, 'truncated');
    assert.equal(result.evidence?.facts.memberCount, 2);
    assert.match(String(result.summary), /a\.txt/);
    assert.doesNotMatch(String(result.summary), /nested\/b\.md/);
  } finally {
    cleanup();
  }
});

test('document_read uses a configured PDF extractor and fails closed without one', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'conchbase-pdf-'));
  try {
    writeFileSync(path.join(root, 'paper.pdf'), Buffer.from('%PDF-1.4\nfake', 'utf8'));
    const without = createDocumentTools({ root });
    await assert.rejects(
      async () => await without.invoke('document_read', { path: 'paper.pdf' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unsupported_format',
    );
    const withExtractor = createDocumentTools({
      root,
      pdf: { id: 'fixture', extract: async () => 'Extracted paper text' },
    });
    const result = await withExtractor.invoke('document_read', { path: 'paper.pdf' });
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.equal(result.evidence?.facts.format, 'pdf');
    assert.match(String(result.summary), /Extracted paper text/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
