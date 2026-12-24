import type { LetterFacts } from '@ivu/contracts';

// The enrolment letter document (Milestone 1 task 58; CMS-SIS-06). A small,
// fixed, text-only PDF written here instead of a PDF library (no new
// dependency): one A4 page in the standard Helvetica font, so nothing is
// embedded and the bytes depend only on the facts. It states the verified
// facts of the record and nothing else: no accreditation or recognition
// claim, no grade, no free text from anyone (CMS-SIS-06; AGENTS.md section
// 3 "Out of scope": no claim of accreditation that has not been verified).
// The awarding body is printed exactly as the program authorization words
// it. Text is limited to the Windows-1252 characters the standard fonts
// have; a value outside them refuses the letter
// (`sis.letter_text_unprintable`) rather than print it wrongly.

/** A letter could not be written. */
export class LetterRenderError extends Error {
  override readonly name = 'LetterRenderError';

  constructor(readonly code: 'sis.letter_text_unprintable') {
    super(code);
  }
}

/** What the letter shows: the record's facts, the student's name and the reference. */
export interface LetterContent {
  readonly facts: LetterFacts;
  readonly givenName: string;
  readonly familyName: string;
  readonly reference: string;
}

const LEVELS: Readonly<Record<LetterFacts['qualificationLevel'], string>> = {
  ug: 'Undergraduate',
  pg: 'Postgraduate',
  ce: 'Continuing education',
  micro: 'Micro-credential',
};

const MODES: Readonly<Record<LetterFacts['deliveryMode'], string>> = {
  online: 'Online',
  support_centre: 'Online with a support centre',
  hybrid: 'Hybrid',
};

/** The lines of the letter, top to bottom, with their font size. */
export function letterLines(content: LetterContent): { text: string; size: number }[] {
  const { facts } = content;
  const name = `${content.givenName} ${content.familyName}`.trim();
  return [
    { text: 'Imperial Virtual University', size: 18 },
    { text: 'Enrolment letter', size: 14 },
    { text: '', size: 11 },
    { text: `Issued on: ${facts.issuedOn}`, size: 11 },
    { text: `Verification reference: ${content.reference}`, size: 11 },
    { text: '', size: 11 },
    { text: 'This letter confirms, from the student record on the issue date, that', size: 11 },
    { text: name, size: 12 },
    { text: `Student number: ${facts.studentNumber}`, size: 11 },
    { text: 'is enrolled, with the status active, on the following programme:', size: 11 },
    { text: '', size: 11 },
    { text: `Programme: ${facts.programName}`, size: 11 },
    { text: `Programme code: ${facts.programCode}, version ${facts.programVersionNo}`, size: 11 },
    { text: `Qualification level: ${LEVELS[facts.qualificationLevel]}`, size: 11 },
    { text: `Awarding body: ${facts.awardingBody}`, size: 11 },
    { text: `Mode of study: ${MODES[facts.deliveryMode]}`, size: 11 },
    { text: `Start date: ${facts.startedOn}`, size: 11 },
    { text: `Programme length: ${facts.durationMonths} months`, size: 11 },
    { text: '', size: 11 },
    {
      text: 'This letter states only facts held in the student record on the issue date.',
      size: 9,
    },
    { text: 'It makes no statement about grades, accreditation or recognition.', size: 9 },
    { text: 'Anyone can check it with the verification reference on the IVU website;', size: 9 },
    { text: 'the check answers only whether the letter is valid or revoked.', size: 9 },
  ];
}

// Windows-1252 bytes of the characters above 0x7f that are not Latin-1.
const CP1252_EXTRA: Readonly<Record<number, number>> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
};

/** A PDF string literal of `text` in WinAnsi bytes, or a refusal. */
function pdfString(text: string): Buffer {
  const bytes: number[] = [0x28];
  for (const character of text.normalize('NFC')) {
    const point = character.codePointAt(0)!;
    let byte: number | undefined;
    if (point >= 0x20 && point <= 0x7e) byte = point;
    else if (point >= 0xa0 && point <= 0xff) byte = point;
    else byte = CP1252_EXTRA[point];
    if (byte === undefined) throw new LetterRenderError('sis.letter_text_unprintable');
    // Parentheses and backslashes are escaped inside a literal string.
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) bytes.push(0x5c);
    bytes.push(byte);
  }
  bytes.push(0x29);
  return Buffer.from(bytes);
}

/** The PDF bytes of one letter. */
export function renderLetterPdf(content: LetterContent): Buffer {
  const parts: Buffer[] = [Buffer.from('BT\n/F1 11 Tf\n72 770 Td\n', 'latin1')];
  let first = true;
  for (const line of letterLines(content)) {
    const step = first ? 0 : -(line.size + 7);
    first = false;
    parts.push(Buffer.from(`/F1 ${line.size} Tf\n0 ${step} Td\n`, 'latin1'));
    parts.push(pdfString(line.text), Buffer.from(' Tj\n', 'latin1'));
  }
  parts.push(Buffer.from('ET\n', 'latin1'));
  const stream = Buffer.concat(parts);
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ' +
        '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      'latin1',
    ),
    Buffer.from(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      'latin1',
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, 'latin1'),
      stream,
      Buffer.from('endstream', 'latin1'),
    ]),
  ];
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let length = chunks[0]!.length;
  objects.forEach((body, index) => {
    offsets.push(length);
    const object = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`, 'latin1'),
      body,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    chunks.push(object);
    length += object.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}
