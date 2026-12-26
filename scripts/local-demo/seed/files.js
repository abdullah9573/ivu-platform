// Applicant uploads of the demo seed, the way the browser does them (task
// 6): the API signs a presigned POST, the bytes go to the local S3 emulator,
// the API completes the file and the worker's malware scan (the local fake)
// marks it available. The files are tiny fake PDFs.
import { createHash } from 'node:crypto';
import { waitFor } from './keycloak-users.js';

/**
 * A small fake PDF: the magic bytes the worker checks, then fake text.
 * @param {string} label What the document is.
 * @returns {Buffer} The bytes.
 */
function fakePdf(label) {
  return Buffer.from(`%PDF-1.4\n% Example demo document: ${label}\n%%EOF\n`);
}

/**
 * Uploads one document as the person and waits until it is available.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {import('./people.js').DemoPerson} person The uploader.
 * @param {'admissions.evidence' | 'admissions.identity_document'} purpose The file purpose.
 * @param {string} label What the document is.
 * @returns {Promise<string>} The file id.
 */
export async function uploadOwnFile(ctx, person, purpose, label) {
  const bytes = fakePdf(label);
  const created = await ctx.api.post(person, '/v1/me/files', {
    purpose,
    contentType: 'application/pdf',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  const form = new FormData();
  for (const [name, value] of Object.entries(created.upload.fields))
    form.append(name, String(value));
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), `${label}.pdf`);
  const upload = await fetch(created.upload.url, { method: 'POST', body: form });
  if (!upload.ok) throw new Error(`upload to the local S3 emulator failed (${upload.status})`);
  await ctx.api.post(person, `/v1/me/files/${created.file.id}/complete`);
  await waitFor(`the malware scan of ${label}`, async () => {
    const file = await ctx.api.get(person, `/v1/me/files/${created.file.id}`);
    if (file.status === 'rejected') throw new Error(`file ${label} was rejected`);
    return file.status === 'available';
  });
  return created.file.id;
}
