import type { CloudSyncStatus } from './cloudSync';
import { createBlankCircuit, createSampleProject } from './samples';
import type { ProjectDocument, ProjectSettings } from './types';

export type NewProjectChoice = 'save_cloud' | 'save_local' | 'discard' | 'cancel';

export interface NewProjectGuardParams {
  syncStatus: CloudSyncStatus;
  linkedProjectId: string | null;
  isPristineBlank: boolean;
}

export interface OpenCloudGuardParams extends NewProjectGuardParams {
  targetProjectId: string;
}

export function shouldConfirmBeforeNewProject(params: NewProjectGuardParams): boolean {
  if (params.isPristineBlank) return false;
  if (params.linkedProjectId !== null && params.syncStatus === 'synced') return false;
  return true;
}

export function shouldConfirmBeforeOpenCloudProject(params: OpenCloudGuardParams): boolean {
  if (params.isPristineBlank) return false;
  if (params.linkedProjectId !== null && params.syncStatus === 'synced') return false;
  return true;
}

/**
 * Loading a sample replaces open workspace tabs. Confirm whenever at least one
 * tab remains open so the user is never surprised by overwritten tabs.
 */
export function shouldConfirmBeforeLoadSample(openTabCount: number): boolean {
  return openTabCount > 0;
}

export function createBlankLogicProject(
  currentSettings?: Partial<ProjectSettings>,
): ProjectDocument {
  const defaults = createSampleProject().settings;
  const mainId = 'circuit_main';
  const mainCircuit = createBlankCircuit(mainId, 'Main');
  return {
    version: 1,
    name: 'Untitled Logic Project',
    activeCircuitId: mainId,
    openTabIds: [mainId],
    circuits: {
      [mainId]: mainCircuit,
    },
    settings: {
      ...defaults,
      ...currentSettings,
      clockRunning: false,
    },
  };
}
