import { describe, expect, it } from 'vitest';
import {
  createBlankLogicProject,
  shouldConfirmBeforeLoadSample,
  shouldConfirmBeforeNewProject,
  shouldConfirmBeforeOpenCloudProject,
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

  it('requires confirmation before loading a sample whenever at least one tab remains open', () => {
    expect(shouldConfirmBeforeLoadSample(0)).toBe(false);
    expect(shouldConfirmBeforeLoadSample(1)).toBe(true);
    expect(shouldConfirmBeforeLoadSample(3)).toBe(true);
  });

  it('guards opening a recent cloud project when current work is not synced to cloud', () => {
    expect(
      shouldConfirmBeforeOpenCloudProject({
        targetProjectId: 'p2',
        linkedProjectId: null,
        syncStatus: 'local',
        isPristineBlank: false,
      }),
    ).toBe(true);
    expect(
      shouldConfirmBeforeOpenCloudProject({
        targetProjectId: 'p2',
        linkedProjectId: 'p1',
        syncStatus: 'dirty',
        isPristineBlank: false,
      }),
    ).toBe(true);
    expect(
      shouldConfirmBeforeOpenCloudProject({
        targetProjectId: 'p2',
        linkedProjectId: 'p1',
        syncStatus: 'synced',
        isPristineBlank: false,
      }),
    ).toBe(false);
    expect(
      shouldConfirmBeforeOpenCloudProject({
        targetProjectId: 'p2',
        linkedProjectId: null,
        syncStatus: 'local',
        isPristineBlank: true,
      }),
    ).toBe(false);
  });
});
