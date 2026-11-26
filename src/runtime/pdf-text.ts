/**
 * PDF text extraction behind an explicit operator decision.
 *
 * A PDF is a program-ish container: parsers have a long history of memory and
 * CPU bugs on hostile input. Rather than bundle one, the Runtime accepts a
 * configured extractor — a fixed executable it can run without a shell — and
 * fails closed when none is configured.
 *
 * The extractor receives a temporary copy of the file the Runtime already
 * validated, never a path chosen by the model, and its output is bounded.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface PdfExtractor {
  /** Short label for diagnostics and evidence, e.g. `pdftotext`. */
  readonly id: string;
  extract(bytes: Uint8Array): Promise<string>;
}

export interface PdfExtractorOptions {
  /** Executable name or absolute path; run with a fixed argv, never a shell. */
  readonly executable: string;
  /** Argv template. `{{pdf}}` is replaced by a temporary path, `{{out}}` by an output path. */
  readonly args: readonly string[];
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

export function createPdfExtractor(options: PdfExtractorOptions): PdfExtractor {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  return Object.freeze({
    id: path.basename(options.executable),
    async extract(bytes: Uint8Array): Promise<string> {
      const work = mkdtempSync(path.join(tmpdir(), 'conchbase-pdf-'));
      const source = path.join(work, 'input.pdf');
      writeFileSync(source, bytes);
      try {
        const argv = options.args.map((arg) => arg.replaceAll('{{pdf}}', source).replaceAll('{{out}}', work));
        const result = await new Promise<{ code: number; stdout: string }>((resolve) => {
          const child = spawn(options.executable, argv, { shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
          let stdout = '';
          const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
          child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
          child.on('error', () => { clearTimeout(timer); resolve({ code: 127, stdout: '' }); });
          child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout }); });
        });
        if (result.code !== 0) throw new Error('pdf extraction failed');
        /*
         * Prefer a written output file over stdout: some converters (LibreOffice)
         * print progress lines to stdout, which would otherwise be presented to
         * the model as document content.
         */
        let text = '';
        try { text = readFileSync(path.join(work, 'input.txt'), 'utf8'); } catch { text = ''; }
        if (text.trim().length === 0) text = result.stdout;
        /*
         * A converter that echoes the PDF back (or emits binary) has not
         * extracted text. Refusing is honest: presenting compressed streams as
         * document content is worse than saying extraction is unavailable.
         */
        const sample = text.slice(0, 4_000);
        const suspicious = sample.includes('%PDF-') || sample.includes('\u0000')
          || (sample.match(/[^\x09\x0a\x0d\x20-\u00ff]/g)?.length ?? 0) > sample.length * 0.05;
        if (suspicious) throw new Error('pdf extractor did not produce text');
        return text.slice(0, maxBytes);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  });
}
