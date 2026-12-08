import { expect, it } from 'vitest';
import { reconcileRestoredProfilePins } from '../profile-backup';

it('preserves newer PIN edits while syncing untouched locks from a saved backup', () => {
  const submitted = [
    { id: 'viewer', lock: 'previous viewer lock' },
    { id: 'sibling', lock: 'previous sibling lock' },
    { id: 'removed', lock: 'previous removed lock' },
  ];
  const draft = [
    { id: 'viewer', name: 'Changed after save', lock: 'unsaved lock' },
    { id: 'sibling', name: 'Renamed after save', lock: submitted[1].lock },
    { id: 'added', name: 'Added after save' },
  ];
  const saved = [
    { id: '', lock: 'current owner lock' },
    { id: 'viewer', lock: 'current viewer lock' },
    { id: 'sibling', lock: 'current sibling lock' },
    { id: 'removed', lock: 'current removed lock' },
    { id: 'added', lock: 'existing server lock' },
  ];
  expect(reconcileRestoredProfilePins(draft, submitted, saved)).toEqual([
    { id: '', lock: 'current owner lock' },
    { id: 'viewer', name: 'Changed after save', lock: 'unsaved lock' },
    { id: 'sibling', name: 'Renamed after save', lock: 'current sibling lock' },
    { id: 'added', name: 'Added after save' },
  ]);
  expect(draft[1].lock).toBe(submitted[1].lock);
});

it('recognizes an explicit lock removal as an edit after submission', () => {
  const draft = [{ id: '', name: 'Owner' }];
  expect(
    reconcileRestoredProfilePins(
      draft,
      [{ id: '', lock: 'previous owner lock' }],
      [{ id: '', lock: 'current owner lock' }]
    )
  ).toEqual(draft);
});
