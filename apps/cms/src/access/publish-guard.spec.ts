import { Forbidden } from 'payload';
import { refuseUnauthorizedWrites } from './publish-guard';

// Editors save drafts only; publishers write no text (Milestone 1 task 33;
// CMS-AWARD-04; owner decision 2026-12-20 `edit_and_publish`; reviews).

const editor = { id: 1, permissions: ['cms.content.edit'] };
const publisher = { id: 2, permissions: ['cms.content.publish'] };

function run(operation: string, user: unknown, args: Record<string, unknown>) {
  return Promise.resolve(
    refuseUnauthorizedWrites({
      args,
      collection: { slug: 'pages' },
      operation,
      req: { user, context: {}, t: ((key: string) => key) as never },
    } as never),
  );
}

describe('refuseUnauthorizedWrites (M1-33)', () => {
  it('lets an editor save drafts and restore a version as a draft', async () => {
    await expect(
      run('update', editor, { draft: true, data: { title: 'x' } }),
    ).resolves.toBeDefined();
    await expect(
      run('create', editor, { draft: true, data: { title: 'x' } }),
    ).resolves.toBeDefined();
    await expect(run('restoreVersion', editor, { draft: true })).resolves.toBeDefined();
  });

  it('refuses an editor unpublishing, updating the live row or restoring it', async () => {
    await expect(run('update', editor, { data: { _status: 'draft' } })).rejects.toBeInstanceOf(
      Forbidden,
    );
    await expect(run('update', editor, { data: { title: 'x' } })).rejects.toBeInstanceOf(Forbidden);
    await expect(
      run('update', editor, { draft: true, data: { _status: 'published' } }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(run('restoreVersion', editor, {})).rejects.toBeInstanceOf(Forbidden);
    await expect(run('create', editor, { data: { title: 'x' } })).rejects.toBeInstanceOf(Forbidden);
  });

  it('refuses a publisher writing a new text, and lets them restore', async () => {
    await expect(run('create', publisher, { data: { title: 'x' } })).rejects.toBeInstanceOf(
      Forbidden,
    );
    await expect(run('restoreVersion', publisher, {})).resolves.toBeDefined();
  });

  it('leaves reads, other people and the server writes alone where due', async () => {
    await expect(run('read', editor, {})).resolves.toBeDefined();
    await expect(run('update', null, { overrideAccess: true, data: {} })).resolves.toBeDefined();
    await expect(run('update', null, { draft: true, data: {} })).rejects.toBeInstanceOf(Forbidden);
  });

  it('refuses the locale publication switches and autosave for everyone', async () => {
    for (const name of [
      'publishAllLocales',
      'unpublishAllLocales',
      'publishSpecificLocale',
      'autosave',
    ]) {
      await expect(
        run('update', editor, { draft: true, data: {}, [name]: true }),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(run('update', publisher, { data: {}, [name]: 'en' })).rejects.toBeInstanceOf(
        Forbidden,
      );
    }
  });
});
