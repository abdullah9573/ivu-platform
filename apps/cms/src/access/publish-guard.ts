import { Forbidden, type CollectionBeforeChangeHook } from 'payload';
import { canPublish } from './roles';

// Only a publisher makes content public (Milestone 1 task 33; SRS
// CMS-AWARD-04 "unauthorized publication is refused"; owner decision
// 2026-12-20: only HQ publishes, through `cms_publisher`). Editors save
// drafts; any write that would leave the document published, a create, an
// update or a version restore (rollback), needs `cms.content.publish`.

/** Refuses a publication by anyone but a publisher. */
export const refuseUnauthorizedPublication: CollectionBeforeChangeHook = ({ data, req }) => {
  if ((data as { _status?: unknown })._status === 'published' && !canPublish(req.user)) {
    throw new Forbidden(req.t);
  }
  return data;
};
