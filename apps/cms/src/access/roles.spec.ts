import { canEdit, canPublish, publishedOrEditors } from './roles';

// The CMS access rules (Milestone 1 task 33; CMS-AWARD-04).

describe('CMS roles (M1-33)', () => {
  const editor = { id: 1, permissions: ['cms.content.edit'] };
  const publisher = { id: 2, permissions: ['cms.content.publish'] };

  it('lets editors and publishers edit, and only publishers publish', () => {
    expect([canEdit(editor), canPublish(editor)]).toEqual([true, false]);
    expect([canEdit(publisher), canPublish(publisher)]).toEqual([true, true]);
    expect([canEdit(null), canPublish({ id: 3, permissions: ['core.tenant.read'] })]).toEqual([
      false,
      false,
    ]);
  });

  it('shows anonymous readers published documents only', () => {
    const anonymous = publishedOrEditors({ req: { user: null } } as never);
    expect(anonymous).toEqual({ _status: { equals: 'published' } });
    expect(publishedOrEditors({ req: { user: editor } } as never)).toBe(true);
  });
});
