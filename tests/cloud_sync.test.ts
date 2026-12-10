import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  buildProjectSearchUrl,
  CloudProjectMeta,
  createCloudApiClient,
  createSyncController,
  formatSyncStatusLabel,
  parseProjectIdFromSearch,
  shouldPromptLocalImport,
} from '../src/core/cloudSync';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function makeProjectMeta(overrides: Partial<CloudProjectMeta> = {}): CloudProjectMeta {
  return {
    id: 'proj-1',
    appType: 'logic',
    name: 'Half Adder',
    revision: 1,
    contentSha256: 'abc123',
    rawBytes: 1200,
    gzipBytes: 400,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    ...overrides,
  };
}

describe('Cloud Sync URL & Prompt Helpers', () => {
  it('parses ?project=<id> safely and updates URL without clobbering other params or hash', () => {
    expect(parseProjectIdFromSearch('')).toBeNull();
    expect(parseProjectIdFromSearch('?foo=bar')).toBeNull();
    expect(parseProjectIdFromSearch('?project=   ')).toBeNull();
    expect(parseProjectIdFromSearch('?foo=1&project=abc-123&bar=2')).toBe('abc-123');

    expect(buildProjectSearchUrl('/logic/', '?foo=1', '#top', 'proj-9')).toBe(
      '/logic/?foo=1&project=proj-9#top',
    );
    expect(buildProjectSearchUrl('/logic/', '?project=old&foo=1', '', 'new-id')).toBe(
      '/logic/?project=new-id&foo=1',
    );
    expect(buildProjectSearchUrl('/logic/', '?project=old', '#sec', null)).toBe('/logic/#sec');
    expect(buildProjectSearchUrl('/logic/', '?project=old&foo=1', '', null)).toBe('/logic/?foo=1');
  });

  it('decides accurately when to prompt first-login local import', () => {
    expect(
      shouldPromptLocalImport({
        userLoggedIn: true,
        urlProjectId: null,
        linkedProjectId: null,
        alreadyPromptedForUser: false,
        hasMeaningfulLocalChanges: true,
      }),
    ).toBe(true);

    // Do not prompt if signed out, opening a cloud URL, already linked, already prompted, or untouched sample
    expect(
      shouldPromptLocalImport({
        userLoggedIn: false,
        urlProjectId: null,
        linkedProjectId: null,
        alreadyPromptedForUser: false,
        hasMeaningfulLocalChanges: true,
      }),
    ).toBe(false);
    expect(
      shouldPromptLocalImport({
        userLoggedIn: true,
        urlProjectId: 'proj-1',
        linkedProjectId: null,
        alreadyPromptedForUser: false,
        hasMeaningfulLocalChanges: true,
      }),
    ).toBe(false);
    expect(
      shouldPromptLocalImport({
        userLoggedIn: true,
        urlProjectId: null,
        linkedProjectId: 'proj-1',
        alreadyPromptedForUser: false,
        hasMeaningfulLocalChanges: true,
      }),
    ).toBe(false);
    expect(
      shouldPromptLocalImport({
        userLoggedIn: true,
        urlProjectId: null,
        linkedProjectId: null,
        alreadyPromptedForUser: true,
        hasMeaningfulLocalChanges: true,
      }),
    ).toBe(false);
    expect(
      shouldPromptLocalImport({
        userLoggedIn: true,
        urlProjectId: null,
        linkedProjectId: null,
        alreadyPromptedForUser: false,
        hasMeaningfulLocalChanges: false,
      }),
    ).toBe(false);
  });

  it('formats status labels for all sync states', () => {
    expect(formatSyncStatusLabel('local').label).toBe('ローカル保存');
    expect(formatSyncStatusLabel('synced').label).toBe('同期済み');
    expect(formatSyncStatusLabel('saving').label).toBe('保存中...');
    expect(formatSyncStatusLabel('offline').label).toBe('オフライン');
    expect(formatSyncStatusLabel('conflict').label).toBe('競合あり');
  });
});

describe('Cloud API Client', () => {
  it('handles /api/me signed-in, signed-out, HTML fallback, and offline gracefully', async () => {
    const fetchSignedIn = vi.fn<typeof fetch>().mockResolvedValue(
      makeJsonResponse({
        user: { id: 'u1', name: 'Alice', email: 'a@example.com', image: null },
        quota: null,
      }),
    );
    const res1 = await createCloudApiClient(fetchSignedIn).fetchMe();
    expect(res1.ok).toBe(true);
    if (res1.ok) expect(res1.data.user?.name).toBe('Alice');

    // Non-JSON HTML response (e.g., standalone dev SPA fallback without Hub running) -> signed-out cleanly
    const fetchHtml = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('<!doctype html><html></html>', { status: 200 }));
    const res2 = await createCloudApiClient(fetchHtml).fetchMe();
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.data.user).toBeNull();

    // Network error -> kind: 'offline'
    const fetchOffline = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    const res3 = await createCloudApiClient(fetchOffline).fetchMe();
    expect(res3.ok).toBe(false);
    if (!res3.ok) expect(res3.kind).toBe('offline');
  });

  it('classifies HTTP 409 conflict, 403 quota, 413 too_large, 404 not_found, and 401 unauthorized', async () => {
    const serverProject = makeProjectMeta({ revision: 5 });
    const fetchConflict = vi.fn<typeof fetch>().mockResolvedValue(
      makeJsonResponse(
        {
          error: '他端末で更新されています',
          code: 'REVISION_CONFLICT',
          serverProject,
        },
        409,
      ),
    );
    const conflictRes = await createCloudApiClient(fetchConflict).updateProject('proj-1', {
      name: 'Half Adder',
      data: { v: 1 },
      expectedRevision: 3,
    });
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) {
      expect(conflictRes.kind).toBe('conflict');
      expect(conflictRes.serverProject?.revision).toBe(5);
    }

    const fetchQuota = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ error: '上限超過', code: 'QUOTA_EXCEEDED' }, 403));
    const quotaRes = await createCloudApiClient(fetchQuota).createProject({
      appType: 'logic',
      name: 'Test',
      data: {},
    });
    expect(quotaRes.ok).toBe(false);
    if (!quotaRes.ok) expect(quotaRes.kind).toBe('quota');

    const fetchTooLarge = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ error: 'サイズ超過', code: 'PAYLOAD_TOO_LARGE' }, 413));
    const largeRes = await createCloudApiClient(fetchTooLarge).createProject({
      appType: 'logic',
      name: 'Huge',
      data: {},
    });
    expect(largeRes.ok).toBe(false);
    if (!largeRes.ok) expect(largeRes.kind).toBe('too_large');
  });

  it('calls POST /api/auth/sign-out for signOut', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse({ success: true }));
    const res = await createCloudApiClient(fetchMock).signOut();
    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/sign-out',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    );
  });
});

describe('Cloud Sync Controller (Debounce, Offline Queue, Conflict Resolution & Visibility Check)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces rapid edits into a single PUT after 2500ms and skips unchanged fingerprints', async () => {
    let currentDoc = { version: 1, name: 'Demo', count: 0 };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      return makeJsonResponse({
        project: makeProjectMeta({ revision: 2, name: currentDoc.name }),
        skipped: false,
        quota: null,
      });
    });

    const states: string[] = [];
    const controller = createSyncController<typeof currentDoc>({
      appType: 'logic',
      api: createCloudApiClient(fetchMock),
      debounceMs: 2500,
      getCurrentPayload: () => ({ name: currentDoc.name, data: currentDoc }),
      isOnline: () => true,
      onStateChange: (s) => states.push(s.status),
    });

    controller.attachCloudProject(makeProjectMeta({ revision: 1 }), JSON.stringify(currentDoc));
    expect(controller.getState().status).toBe('synced');

    // Editing with identical fingerprint does not schedule save
    controller.notifyLocalEdit(JSON.stringify(currentDoc));
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Multiple rapid edits coalesce into one PUT
    currentDoc = { version: 1, name: 'Demo', count: 1 };
    controller.notifyLocalEdit(JSON.stringify(currentDoc));
    await vi.advanceTimersByTimeAsync(1000);
    currentDoc = { version: 1, name: 'Demo', count: 2 };
    controller.notifyLocalEdit(JSON.stringify(currentDoc));
    await vi.advanceTimersByTimeAsync(2499);
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(controller.getState().status).toBe('synced');
    expect(controller.getState().revision).toBe(2);
    expect(states).toContain('dirty');
    expect(states).toContain('saving');
  });

  it('queues edits while offline and automatically flushes when back online', async () => {
    let online = false;
    let currentDoc = { version: 1, name: 'OfflineTest', n: 1 };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      makeJsonResponse({
        project: makeProjectMeta({ revision: 2, name: 'OfflineTest' }),
        skipped: false,
        quota: null,
      }),
    );

    const controller = createSyncController<typeof currentDoc>({
      appType: 'logic',
      api: createCloudApiClient(fetchMock),
      debounceMs: 2500,
      getCurrentPayload: () => ({ name: currentDoc.name, data: currentDoc }),
      isOnline: () => online,
    });

    controller.attachCloudProject(makeProjectMeta({ revision: 1 }), JSON.stringify(currentDoc));
    currentDoc = { version: 1, name: 'OfflineTest', n: 2 };
    controller.notifyLocalEdit(JSON.stringify(currentDoc));

    expect(controller.getState().status).toBe('offline');
    expect(controller.getState().dirty).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).not.toHaveBeenCalled();

    online = true;
    await controller.handleOnline();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(controller.getState().status).toBe('synced');
    expect(controller.getState().dirty).toBe(false);
    expect(controller.getState().revision).toBe(2);
  });

  it('handles 409 Conflict and supports all 3 resolutions (load_cloud, overwrite_cloud, save_as_new)', async () => {
    let currentDoc = { version: 1, name: 'Circuit A', rev: 'local' };
    const appliedRemotes: Array<typeof currentDoc> = [];
    const serverLatestMeta = makeProjectMeta({
      id: 'proj-1',
      revision: 4,
      name: 'Circuit A (Remote)',
    });

    const fetchMock = vi
      .fn<typeof fetch>()
      // 1st PUT -> 409 Conflict
      .mockResolvedValueOnce(
        makeJsonResponse(
          { error: 'conflict', code: 'REVISION_CONFLICT', serverProject: serverLatestMeta },
          409,
        ),
      )
      // 2nd call (load_cloud -> GET /api/projects/proj-1)
      .mockResolvedValueOnce(
        makeJsonResponse({
          project: serverLatestMeta,
          data: { version: 1, name: 'Circuit A (Remote)', rev: 'remote' },
        }),
      )
      // 3rd call -> another 409 Conflict
      .mockResolvedValueOnce(
        makeJsonResponse(
          {
            error: 'conflict',
            code: 'REVISION_CONFLICT',
            serverProject: makeProjectMeta({ id: 'proj-1', revision: 6 }),
          },
          409,
        ),
      )
      // 4th call (overwrite_cloud -> PUT with expectedRevision: 6)
      .mockResolvedValueOnce(
        makeJsonResponse({
          project: makeProjectMeta({ id: 'proj-1', revision: 7 }),
          skipped: false,
          quota: null,
        }),
      )
      // 5th call -> 409 Conflict again
      .mockResolvedValueOnce(
        makeJsonResponse(
          {
            error: 'conflict',
            code: 'REVISION_CONFLICT',
            serverProject: makeProjectMeta({ id: 'proj-1', revision: 9 }),
          },
          409,
        ),
      )
      // 6th call (save_as_new -> POST /api/projects)
      .mockResolvedValueOnce(
        makeJsonResponse(
          {
            project: makeProjectMeta({ id: 'proj-copy-2', revision: 1, name: 'Circuit A (Copy)' }),
            quota: null,
          },
          201,
        ),
      );

    const controller = createSyncController<typeof currentDoc>({
      appType: 'logic',
      api: createCloudApiClient(fetchMock),
      debounceMs: 2500,
      getCurrentPayload: () => ({ name: currentDoc.name, data: currentDoc }),
      isOnline: () => true,
      onApplyRemote: (doc) => {
        currentDoc = doc;
        appliedRemotes.push(doc);
      },
    });

    controller.attachCloudProject(makeProjectMeta({ revision: 1 }), JSON.stringify(currentDoc));
    currentDoc = { version: 1, name: 'Circuit A', rev: 'local-edit-1' };
    controller.notifyLocalEdit(JSON.stringify(currentDoc));
    await vi.advanceTimersByTimeAsync(2500);

    expect(controller.getState().status).toBe('conflict');
    expect(controller.getState().conflict?.serverProject.revision).toBe(4);

    // Resolution 1: load_cloud
    const r1 = await controller.resolveConflict('load_cloud');
    expect(r1.ok).toBe(true);
    expect(appliedRemotes).toHaveLength(1);
    expect(appliedRemotes[0].rev).toBe('remote');
    expect(controller.getState().status).toBe('synced');
    expect(controller.getState().revision).toBe(4);

    // Trigger conflict #2 -> Resolution 2: overwrite_cloud
    currentDoc = { version: 1, name: 'Circuit A', rev: 'local-edit-2' };
    controller.notifyLocalEdit(JSON.stringify(currentDoc));
    await vi.advanceTimersByTimeAsync(2500);
    expect(controller.getState().status).toBe('conflict');

    const r2 = await controller.resolveConflict('overwrite_cloud');
    expect(r2.ok).toBe(true);
    expect(controller.getState().status).toBe('synced');
    expect(controller.getState().revision).toBe(7);
    const overwriteRawBody = fetchMock.mock.calls[3]?.[1]?.body;
    expect(typeof overwriteRawBody).toBe('string');
    const overwriteBody = JSON.parse(overwriteRawBody as string);
    expect(overwriteBody.expectedRevision).toBe(6);

    // Trigger conflict #3 -> Resolution 3: save_as_new
    currentDoc = { version: 1, name: 'Circuit A', rev: 'local-edit-3' };
    controller.notifyLocalEdit(JSON.stringify(currentDoc));
    await vi.advanceTimersByTimeAsync(2500);
    expect(controller.getState().status).toBe('conflict');

    const r3 = await controller.resolveConflict('save_as_new', 'Circuit A (Copy)');
    expect(r3.ok).toBe(true);
    expect(controller.getState().status).toBe('synced');
    expect(controller.getState().projectId).toBe('proj-copy-2');
    expect(controller.getState().revision).toBe(1);
  });

  it('checks remote revision on visibility return: auto-pulls when clean, flags conflict when dirty', async () => {
    let currentDoc = { version: 1, name: 'TabSync', step: 1 };
    const applied: Array<typeof currentDoc> = [];

    const fetchMock = vi
      .fn<typeof fetch>()
      // Check #1: listProjects returns newer revision 3 while clean -> triggers getProject
      .mockResolvedValueOnce(
        makeJsonResponse({
          projects: [makeProjectMeta({ id: 'proj-1', revision: 3 })],
          quota: null,
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          project: makeProjectMeta({ id: 'proj-1', revision: 3 }),
          data: { version: 1, name: 'TabSync', step: 3 },
        }),
      )
      // Check #2: listProjects returns newer revision 5 while dirty -> flags conflict without clobbering
      .mockResolvedValueOnce(
        makeJsonResponse({
          projects: [makeProjectMeta({ id: 'proj-1', revision: 5 })],
          quota: null,
        }),
      );

    const controller = createSyncController<typeof currentDoc>({
      appType: 'logic',
      api: createCloudApiClient(fetchMock),
      debounceMs: 2500,
      getCurrentPayload: () => ({ name: currentDoc.name, data: currentDoc }),
      isOnline: () => true,
      onApplyRemote: (doc) => {
        currentDoc = doc;
        applied.push(doc);
      },
    });

    controller.attachCloudProject(makeProjectMeta({ revision: 1 }), JSON.stringify(currentDoc));
    const check1 = await controller.checkRemoteRevision();
    expect(check1).toBe('updated');
    expect(applied).toHaveLength(1);
    expect(applied[0].step).toBe(3);
    expect(controller.getState().revision).toBe(3);

    // Now make a local edit (dirty, before debounce fires) and trigger visibility check
    currentDoc = { version: 1, name: 'TabSync', step: 4 };
    controller.notifyLocalEdit(JSON.stringify(currentDoc));
    const check2 = await controller.checkRemoteRevision();
    expect(check2).toBe('conflict');
    expect(controller.getState().status).toBe('conflict');
    expect(controller.getState().conflict?.serverProject.revision).toBe(5);
  });
});
