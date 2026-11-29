import { describe, expect, it } from 'vitest';
import { applicationDeadlineClosesAt, applicationDeadlineOpenCutoff, isApplicationDeadlinePassed, isAllowedResumeMime, normalizeApplicationDeadline, resumeExt, sniffResumeMime } from './jobs';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const bytes = (...parts: Array<number[] | string>): Uint8Array => {
  const flat: number[] = [];
  for (const p of parts) {
    if (typeof p === 'string') flat.push(...[...p].map((c) => c.charCodeAt(0)));
    else flat.push(...p);
  }
  return new Uint8Array(flat);
};

const ZIP = [0x50, 0x4b, 0x03, 0x04];
/** Filler for the fixed-width fields between the ZIP signature and the entry name. */
const ZIP_ENTRY_HEADER = [0x14, 0x00, 0x00, 0x00];
const PDF = bytes([0x25, 0x50, 0x44, 0x46], '-1.7\n%????');
/** A ZIP whose entry table names a `word/` part — i.e. a WordprocessingML package. */
const docx = bytes(ZIP, ZIP_ENTRY_HEADER, '[Content_Types].xml', 'word/document.xml');

describe('sniffResumeMime', () => {
  it('detects a PDF from its signature', () => {
    expect(sniffResumeMime(PDF)).toBe('application/pdf');
  });

  it('detects a DOCX by its ZIP container plus a word/ part', () => {
    expect(sniffResumeMime(docx)).toBe(DOCX);
  });

  it('rejects other OOXML packages that share the ZIP signature', () => {
    // .xlsx and .pptx are ZIPs too — the word/ part is what distinguishes a DOCX.
    expect(sniffResumeMime(bytes(ZIP, '[Content_Types].xml', 'xl/workbook.xml'))).toBeNull();
    expect(sniffResumeMime(bytes(ZIP, '[Content_Types].xml', 'ppt/presentation.xml'))).toBeNull();
  });

  it('rejects a plain ZIP and a renamed archive', () => {
    expect(sniffResumeMime(bytes(ZIP, 'notes.txt'))).toBeNull();
    expect(sniffResumeMime(bytes(ZIP))).toBeNull();
  });

  it('rejects images and scripts, which are NOT valid résumés', () => {
    expect(sniffResumeMime(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBeNull(); // JPEG
    expect(sniffResumeMime(bytes([0x89, 0x50, 0x4e, 0x47]))).toBeNull(); // PNG
    expect(sniffResumeMime(bytes('#!/bin/sh\nrm -rf /'))).toBeNull();
    expect(sniffResumeMime(new Uint8Array())).toBeNull();
  });

  it('does not read past a short buffer', () => {
    expect(sniffResumeMime(bytes([0x25, 0x50]))).toBeNull();
    expect(sniffResumeMime(bytes([0x50, 0x4b]))).toBeNull();
  });

  it('only ever returns a MIME on the résumé allow-list', () => {
    for (const b of [PDF, docx]) {
      const mime = sniffResumeMime(b);
      expect(mime).not.toBeNull();
      expect(isAllowedResumeMime(mime!)).toBe(true);
    }
  });
});

describe('resumeExt', () => {
  it('maps each résumé MIME to its extension', () => {
    expect(resumeExt('application/pdf')).toBe('pdf');
    expect(resumeExt(DOCX)).toBe('docx');
  });
});

describe('application deadline includes its own day, Belize time', () => {
  const dec20 = new Date('2026-12-20T00:00:00.000Z');
  it('closes at the end of the day in Belize (06:00Z next day), inclusive', () => {
    expect(applicationDeadlineClosesAt(dec20).toISOString()).toBe('2026-12-21T05:59:59.999Z');
    expect(isApplicationDeadlinePassed(dec20, new Date('2026-12-19T23:00:00Z'))).toBe(false);
    expect(isApplicationDeadlinePassed(dec20, new Date('2026-12-21T05:59:59.999Z'))).toBe(false);
    expect(isApplicationDeadlinePassed(dec20, new Date('2026-12-21T06:00:00.000Z'))).toBe(true);
    expect(isApplicationDeadlinePassed(null)).toBe(false);
  });
  it('the SQL cutoff agrees with the JS check at every boundary', () => {
    for (const iso of ['2026-12-19T18:00:00Z', '2026-12-20T12:00:00Z', '2026-12-21T05:59:59.999Z', '2026-12-21T06:00:00Z', '2026-12-22T00:00:00Z']) {
      const now = new Date(iso);
      expect(dec20 >= applicationDeadlineOpenCutoff(now)).toBe(!isApplicationDeadlinePassed(dec20, now));
    }
  });
  it('normalizes a time-bearing value to its calendar date', () => {
    expect(normalizeApplicationDeadline(new Date('2026-12-20T17:45:00Z')).toISOString()).toBe('2026-12-20T00:00:00.000Z');
  });
});
