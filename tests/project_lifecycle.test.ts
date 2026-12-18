import { describe, expect, it } from 'vitest';
import {
  createBlankLogicProject,
  shouldConfirmBeforeNewProject,
} from '../src/core/projectLifecycle';

describe('SchaltFlow Logic — New Project 4-choice lifecycle', () => {
  it('creates a clean blank Logic project with 1 empty circuit', () => {
    const blank = createBlankLogicProject();
    expect(blank.name).toBe('Untitled Logic Project');
    expect(Object.keys(blank.circuits)).toHaveLength(1);
    const active = blank.circuits[blank.activeCircuitId];
    expect(active).toBeDefined();
    expect(active.gates).toHaveLength(0);
    expect(active.wires).toHaveLength(0);
  });

  it('guards against losing unsaved local or dirty cloud work', () => {
    expect(
      shouldConfirmBeforeNewProject({
        syncStatus: 'local',
        linkedProjectId: null,
        isPristineBlank: true,
      }),
    ).toBe(false);
    expect(
      shouldConfirmBeforeNewProject({
        syncStatus: 'synced',
        linkedProjectId: 'p1',
        isPristineBlank: false,
      }),
    ).toBe(false);
    expect(
      shouldConfirmBeforeNewProject({
        syncStatus: 'local',
        linkedProjectId: null,
        isPristineBlank: false,
      }),
    ).toBe(true);
    expect(
      shouldConfirmBeforeNewProject({
        syncStatus: 'dirty',
        linkedProjectId: 'p1',
        isPristineBlank: false,
      }),
    ).toBe(true);
  });
});
