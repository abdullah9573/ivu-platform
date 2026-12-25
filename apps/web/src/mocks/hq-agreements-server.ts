/**
 * Preview backend for HQ franchise agreements and territory rights (task 20).
 * Never part of a production build.
 */
import type { AgreementVersion } from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import * as data from './hq-franchise-data';
import { allow, conflict, copy, createOnce, inHq, notFound, notOwn, now } from './hq-helpers';

let agreements = structuredClone(data.franchiseAgreements);
let versions = structuredClone(data.agreementVersions);
let replies = new Map<string, unknown>();
let once = createOnce(replies);

/** Resets the franchise agreements mock store between tests. */
export const resetHqAgreementsStore = () => {
  agreements = structuredClone(data.franchiseAgreements);
  versions = structuredClone(data.agreementVersions);
  replies = new Map();
  once = createOnce(replies);
};

const getAg = (tenantId: string) => {
  const ag = agreements.find((a) => a.tenantId === tenantId);
  if (!ag) throw notFound();
  return ag;
};

const getVer = (tenantId: string, versionId: string) => {
  const ag = getAg(tenantId);
  const v = versions.find((x) => x.id === versionId && x.agreementId === ag.id);
  if (!v) throw notFound();
  return { ag, v };
};

/** HQ franchise agreements and territory rights mock handlers (task 20). */
export const hqAgreementsMockApi: Pick<
  Api,
  | 'franchiseAgreement'
  | 'agreementVersion'
  | 'createAgreementVersion'
  | 'grantTerritoryRight'
  | 'revokeTerritoryRight'
  | 'recordAgreementSignedEvidence'
  | 'approveAgreementVersion'
  | 'withdrawAgreementVersion'
> = {
  franchiseAgreement: async (viewer, tenantId) => {
    inHq(viewer);
    allow(viewer, 'franchise.agreement.approve');
    return copy(getAg(tenantId));
  },
  agreementVersion: async (viewer, tenantId, versionId) => {
    inHq(viewer);
    allow(viewer, 'franchise.agreement.approve');
    return copy(getVer(tenantId, versionId).v);
  },
  createAgreementVersion: (viewer, tenantId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const ag = getAg(tenantId);
      const renewalDate = new Date(
        Date.parse(`${body.expiresOn}T00:00:00Z`) - body.renewalNoticeDays * 86_400_000,
      )
        .toISOString()
        .slice(0, 10);
      const created: AgreementVersion = {
        id: `00000000-0000-4000-8000-${String(700 + versions.length + 1).padStart(12, '0')}`,
        agreementId: ag.id,
        versionNo: ag.versions.length + 1,
        status: 'draft',
        franchiseType: body.franchiseType,
        effectiveFrom: body.effectiveFrom,
        expiresOn: body.expiresOn,
        renewalNoticeDays: body.renewalNoticeDays,
        renewalNoticeOn: renewalDate,
        subFranchisingAllowed: false,
        preparedBy: viewer.personId,
        programs: body.programs.map((p) => ({
          programId: p.programId,
          capacity: p.capacity ?? null,
        })),
        services: body.services,
        territoryRights: [],
        signedEvidence: null,
        approvals: [],
        signedAt: null,
        rowVersion: 1,
        createdAt: now(),
        updatedAt: now(),
      };
      versions.push(created);
      ag.versions.unshift({
        id: created.id,
        versionNo: created.versionNo,
        status: created.status,
        franchiseType: created.franchiseType,
        effectiveFrom: created.effectiveFrom,
        expiresOn: created.expiresOn,
        renewalNoticeOn: created.renewalNoticeOn,
        signedAt: null,
      });
      return created;
    }),
  grantTerritoryRight: (viewer, tenantId, versionId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const { v } = getVer(tenantId, versionId);
      if (v.status !== 'draft') throw conflict();
      v.territoryRights.push({
        id: `00000000-0000-4000-8000-${String(600 + v.territoryRights.length + 1).padStart(12, '0')}`,
        territoryId: body.territoryId,
        countryCode: 'PK',
        areaCode: 'PK-LHE',
        exclusivity: body.exclusivity,
        onlineRecruitmentRule: body.onlineRecruitmentRule ?? 'allowed',
        validFrom: body.validFrom ?? `${v.effectiveFrom}T00:00:00Z`,
        validTo: body.validTo ?? `${v.expiresOn}T23:59:59Z`,
      });
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  revokeTerritoryRight: (viewer, tenantId, versionId, rightId, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const { v } = getVer(tenantId, versionId);
      if (v.status !== 'draft') throw conflict();
      const before = v.territoryRights.length;
      v.territoryRights = v.territoryRights.filter((r) => r.id !== rightId);
      if (v.territoryRights.length === before) throw notFound();
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  recordAgreementSignedEvidence: (viewer, tenantId, versionId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const { v } = getVer(tenantId, versionId);
      if (v.status !== 'draft') throw conflict();
      v.signedEvidence = {
        fileId: body.fileId,
        provider: 's3',
        reference: `agreements/${body.fileId}.pdf`,
        recordedBy: viewer.personId,
        recordedAt: now(),
      };
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  approveAgreementVersion: (viewer, tenantId, versionId, body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const { ag, v } = getVer(tenantId, versionId);
      if (v.status !== 'draft' || v.rowVersion !== body.rowVersion) throw conflict();
      if (!v.signedEvidence || v.signedEvidence.fileId !== body.signedFileId)
        throw new ApiError(422, 'Record the signed agreement file before approving.');
      if (v.approvals.some((a) => a.approverPersonId === viewer.personId)) throw notOwn();
      v.approvals.push({
        approverPersonId: viewer.personId,
        signedFileId: body.signedFileId,
        reasonCode: body.reasonCode,
        approvedAt: now(),
      });
      if (v.approvals.length >= 2) {
        v.status = 'signed';
        v.signedAt = now();
        ag.status = 'signed';
        const sum = ag.versions.find((s) => s.id === v.id);
        if (sum) {
          sum.status = 'signed';
          sum.signedAt = v.signedAt;
        }
      }
      v.rowVersion += 1;
      v.updatedAt = now();
      return v;
    }),
  withdrawAgreementVersion: (viewer, tenantId, versionId, _body, key) =>
    once(key, () => {
      inHq(viewer);
      allow(viewer, 'franchise.agreement.approve');
      const { ag, v } = getVer(tenantId, versionId);
      if (v.status !== 'draft') throw conflict();
      v.status = 'withdrawn';
      v.rowVersion += 1;
      v.updatedAt = now();
      const sum = ag.versions.find((s) => s.id === v.id);
      if (sum) sum.status = 'withdrawn';
      return v;
    }),
};
