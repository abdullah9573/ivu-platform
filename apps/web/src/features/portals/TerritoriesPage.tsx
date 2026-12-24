'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Banner,
  Button,
  Dialog,
  EmptyState,
  Select,
  StatusChip,
  Tabs,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { QueryState } from '@/lib/QueryState';
import { useTerritories } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import type { TerritoryNode } from '@/mocks/portal-data';

const tone = (s: string): 'success' | 'warning' | 'danger' | 'info' =>
  s.startsWith('Suspended')
    ? 'danger'
    : s === 'Under legal review'
      ? 'warning'
      : s === 'Onboarding'
        ? 'info'
        : 'success';

/** Every node with its depth, in tree order. */
function flatten(nodes: TerritoryNode[], depth = 0): { node: TerritoryNode; depth: number }[] {
  return nodes.flatMap((node) => [{ node, depth }, ...flatten(node.children ?? [], depth + 1)]);
}

const TABS = [
  { id: 'tree', label: 'Tree' },
  { id: 'map', label: 'Map' },
  { id: 'rights', label: 'Rights and dates' },
];

/**
 * Territories, laid out as 07-franchise-and-hq page 14: the network as a tree from headquarters
 * down, with each node's kind, status and rights, and any clash of exclusive rights said first
 * (FMS-03). The tree is a table, so it reads well with a screen reader and on a phone.
 */
export function TerritoriesPage() {
  const q = useTerritories();
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [tab, setTab] = useState('tree');
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('Country · Pakistan');
  const [parentName, setParentName] = useState('IVU Headquarters');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState('');

  return (
    <>
      <PageHead
        title="Territories"
        meta={
          <QueryState q={q}>
            {(tree) => {
              const all = flatten(tree);
              const countries = new Set(
                all.map((x) => /· (.+)$/.exec(x.node.kind)?.[1]).filter(Boolean),
              );
              return `HQ \u2192 region \u2192 country \u2192 franchise \u2192 centre · ${all.length} nodes in ${countries.size} countries`;
            }}
          </QueryState>
        }
        actions={
          <Button
            variant="primary"
            onClick={() => {
              setAdded('');
              setError('');
              setAdding(true);
            }}
          >
            Add a territory
          </Button>
        }
      />
      {added ? (
        <div role="status">
          <Banner tone="success" title={added}>
            The territory node is in the tree.
          </Banner>
        </div>
      ) : null}
      <Tabs label="Territory views" tabs={TABS} current={tab} onChange={setTab} />
      {tab !== 'tree' ? (
        <EmptyState title="This view is coming" text="Use the tree for now." />
      ) : (
        <QueryState q={q}>
          {(tree) => {
            const all = flatten(tree);
            const clashes = all.filter((x) => x.node.clash);
            return (
              <>
                {clashes.map((x) => (
                  <Banner key={x.node.name} tone="danger" title="Territory clash found.">
                    {x.node.clash}
                  </Banner>
                ))}
                {/* Focusable because it scrolls sideways on a phone (WCAG 2.1.1, task 38). */}
                <div
                  className="ivu-table-wrap"
                  tabIndex={0}
                  role="region"
                  aria-label="Territory tree"
                >
                  <table className="ivu-table" aria-label="Territory tree">
                    <thead>
                      <tr>
                        <th scope="col">Name</th>
                        <th scope="col">Kind</th>
                        <th scope="col">Status</th>
                        <th scope="col">Rights and size</th>
                      </tr>
                    </thead>
                    <tbody>
                      {all.map(({ node, depth }) => (
                        <tr key={`${depth}-${node.name}`}>
                          <th scope="row" style={{ paddingInlineStart: `${depth * 1.25}rem` }}>
                            {depth > 0 ? (
                              <span aria-hidden="true" className="muted">
                                {'\u2514 '}
                              </span>
                            ) : null}
                            <strong>{node.name}</strong>
                          </th>
                          <td>{node.kind}</td>
                          <td>
                            <StatusChip tone={tone(node.status)}>{node.status}</StatusChip>
                          </td>
                          <td>{node.note ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Banner tone="info" title="Sub-franchising is off for every node.">
                  A centre can only be added under a franchise that is allowed to have centres.
                </Banner>
                <Dialog open={adding} title="Add a territory" onClose={() => setAdding(false)}>
                  <Select
                    label="Parent node"
                    value={parentName}
                    onChange={setParentName}
                    options={all.map((x) => ({ value: x.node.name, label: x.node.name }))}
                  />
                  <TextField
                    label="Territory name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <TextField
                    label="Kind"
                    value={kind}
                    onChange={(e) => setKind(e.target.value)}
                  />
                  <TextField
                    label="Rights and size note"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  {error ? <Banner tone="danger" title="Could not add territory">{error}</Banner> : null}
                  <div className="row">
                    <Button
                      variant="primary"
                      disabled={busy || !name.trim() || !kind.trim()}
                      onClick={async () => {
                        setBusy(true);
                        setError('');
                        try {
                          await api.createTerritory(
                            viewer,
                            { name, kind, parentName, note },
                            keyFor(['add-territory', parentName, name, kind]),
                          );
                          await client.invalidateQueries({ queryKey: ['territories'] });
                          setAdding(false);
                          setName('');
                          setNote('');
                          setAdded('Territory added.');
                        } catch (e) {
                          setError(e instanceof ApiError ? e.message : 'Try again.');
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Save territory
                    </Button>
                    <Button onClick={() => setAdding(false)}>Cancel</Button>
                  </div>
                </Dialog>
              </>
            );
          }}
        </QueryState>
      )}
    </>
  );
}
