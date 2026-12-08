/**
 * A sync deletes nothing it cannot see clearly, asks Pensio for as little as
 * it can, and counts only what Pensio answered (plugin 0.7.1).
 *
 * ⛔ What the 2026-10-20 review found in 0.7.0, each reproduced:
 * - F10: with Mirror delete on, clearing a journal folder field for 5 s
 *   deleted that folder's entries on Pensio, and the notes were never sent
 *   again (their tracking said they were synced). Every settings save also
 *   armed another full sync that nothing cancelled.
 * - F9: mirror delete paged through the whole account on every sync — on
 *   every edit pause and every 5 minutes — spending the account's hourly
 *   request budget that the connection check also needs.
 * - F26: a sync that sent nothing counted as a success, cleared a problem on
 *   screen and said "synced just now" without Pensio being asked anything.
 * - F33: Sync now pressed during an automatic sync said "0 synced, 0
 *   unchanged" at once.
 *
 * Sabotage-checked (2026-10-20), each alone then restored:
 * - mirrorAllowed without the folder-change guard → "clearing a folder field" RED;
 * - mirrorDelete without removeFileTracking → "a restored note is sent again" RED;
 * - mirrorAllowed without the lost-folder guard → "a folder that held notes" RED;
 * - startAutoSync not keeping its timer (so stopWatching cannot clear it) →
 *   "stopping cancels the startup sync" RED;
 * - runSync passing contacted=true always → "a sync that sends nothing" RED;
 * - syncAll without the in-flight join → "a second sync joins" RED;
 * - the chunk loops without `halted` → "the first chunk that fails" RED.
 * Re-checked on 0.7.2 (2026-10-21), where mirror delete deletes by path what
 * this vault synced (sync/mirror.ts) instead of listing the account, each
 * alone then restored (and the hourly gate, which 0.7.2 first dropped with the
 * listing, is back as a margin):
 * - mirrorSkip without the folder-change guard → "clearing a folder field" RED;
 * - mirrorDelete without removeFileTracking → "a restored note is sent again" RED;
 * - mirrorSkip without the lost-folder guard → "a folder that held notes" RED;
 * - mirrorAllowed without the hourly gate → "at most hourly" RED;
 * - onFileDeleted dropping the history at once again → "stays in the history
 *   until Pensio has answered its delete" RED;
 * - processDeletes not queueing a failed delete again → the same test RED.
 * Re-checked 2026-10-27, when the two tests that waited a number of turns
 * (`settleUntil`) were made to await the sync itself: syncAll without the
 * in-flight join → "joins it" RED; the startup-sync checks are listed in
 * "the automatic sync".
 */
import { TFile } from 'obsidian';
import { BulkSyncItem, PensioSettings } from '../../types';
import { SyncEngine } from '../engine';
import { FakeFile, fakeVault } from './fakeVault';

jest.mock('obsidian');

const ok = {
    entries: { created: 1, updated: 0, deleted: 0, skipped: 0, errors: [] },
    people: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: [] },
    total_time_ms: 0,
};

function setup(folders = ['Diary'], files: FakeFile[] = [{ path: 'Diary/2026-10-20.md' }]) {
    let local = files;
    const settings: PensioSettings = {
        apiUrl: 'https://pensio.app', deviceId: 'test', autoSync: true,
        journalFolders: folders.map(folder => ({ folder })), peopleFolder: 'People',
        enableMirrorDelete: true, debugMode: false,
    };
    const vault = fakeVault(() => local);
    (vault.read as jest.Mock).mockImplementation(async (file: { path: string }) => `# ${file.path}\n\nA walk by the river.`);
    const api = {
        isAuthInvalidated: () => false,
        bulkSync: jest.fn().mockResolvedValue(ok),
        getSyncStatus: jest.fn().mockResolvedValue({ total_entries: 1 }),
    };
    const engine = new SyncEngine({ vault } as never, settings, api as never);
    return { engine, settings, api, setFiles: (next: FakeFile[]) => { local = next; } };
}

/**
 * Every sync the engine starts, as its own promise, so a test awaits the sync
 * itself. ⛔ Not a number of event-loop turns: a sync does real I/O (hashing a
 * note uses crypto.subtle), and `settleUntil`, which waited at most 500 turns,
 * gave up before the sync finished on a slow CI runner (run 40593850117:
 * "Received number of calls: 0"). Reproduced here by making the note read
 * take 600 turns: both tests that used it went red.
 */
function syncsStarted(engine: SyncEngine): Promise<unknown>[] {
    const started: Promise<unknown>[] = [];
    const syncAll = engine.syncAll.bind(engine);
    jest.spyOn(engine, 'syncAll').mockImplementation((...args) => {
        const sync = syncAll(...args);
        started.push(sync);
        return sync;
    });
    return started;
}

const sentPaths = (api: { bulkSync: jest.Mock }): string[] =>
    api.bulkSync.mock.calls.flatMap(([entries, people]: [BulkSyncItem[], BulkSyncItem[]]) =>
        [...entries, ...people].filter(item => item.action !== 'delete').map(item => item.file_path));

/** Paths mirror delete (or a live delete) asked Pensio to delete. */
const deletedPaths = (api: { bulkSync: jest.Mock }): string[] =>
    api.bulkSync.mock.calls.flatMap(([entries]: [BulkSyncItem[]]) =>
        entries.filter(item => item.action === 'delete').map(item => item.file_path));

describe('mirror delete', () => {
    it('does not delete a folder’s entries while its folder field is being cleared or retyped', async () => {
        // Two folders, so the sync still sees notes (from Diary) while Travel's
        // field is empty: only the folder-change guard stands in the way.
        const { engine, settings, api } = setup(['Diary', 'Travel'], [{ path: 'Diary/a.md' }, { path: 'Travel/t.md' }]);
        await engine.syncAll(false, { asked: true });

        settings.journalFolders[1].folder = '';          // cleared, about to be retyped
        await engine.syncAll(false, { asked: true });
        settings.journalFolders[1].folder = 'Tra';       // half typed
        await engine.syncAll(false, { asked: true });

        expect(deletedPaths(api)).toEqual([]);
    });

    it('sends a note again when it comes back after mirror delete removed its entry', async () => {
        const { engine, api, setFiles } = setup(['Diary'], [{ path: 'Diary/a.md' }, { path: 'Diary/b.md' }]);
        await engine.syncAll(false, { asked: true });

        // b.md deleted while Obsidian was closed: mirror delete removes its entry.
        setFiles([{ path: 'Diary/a.md' }]);
        await engine.syncAll(false, { asked: true });
        expect(deletedPaths(api)).toEqual(['Diary/b.md']);

        // It comes back, unchanged.
        setFiles([{ path: 'Diary/a.md' }, { path: 'Diary/b.md' }]);
        api.bulkSync.mockClear();
        await engine.syncAll(false, { asked: true });

        expect(sentPaths(api)).toEqual(['Diary/b.md']);
    });

    it('deletes nothing when a folder that held synced notes is gone (renamed, or mistyped)', async () => {
        const { engine, api, setFiles } = setup(['Diary', 'Travel'], [{ path: 'Diary/a.md' }, { path: 'Travel/t.md' }]);
        await engine.syncAll(false, { asked: true });

        setFiles([{ path: 'Diary/a.md' }]); // Travel/ renamed in the vault
        await engine.syncAll(false, { asked: true });

        expect(deletedPaths(api)).toEqual([]);
    });

    it('deletes by itself at most hourly, and at once when she asks', async () => {
        // A margin, not a cost: a folder off the list for a moment must not
        // lose its entries at the next automatic sync (review of 0.7.2).
        const { engine, api, setFiles } = setup(['Diary'], [{ path: 'Diary/a.md' }, { path: 'Diary/b.md' }]);
        await engine.syncAll();                  // automatic: the hour starts
        setFiles([{ path: 'Diary/a.md' }]);
        await engine.syncAll();                  // automatic, a minute later: not yet
        expect(deletedPaths(api)).toEqual([]);

        await engine.syncAll(false, { asked: true });
        expect(deletedPaths(api)).toEqual(['Diary/b.md']);
    });
});

describe('a deleted note', () => {
    it('stays in the history until Pensio has answered its delete, so a failed one is sent again', async () => {
        const { engine, api, setFiles } = setup(['Diary'], [{ path: 'Diary/a.md' }, { path: 'Diary/b.md' }]);
        const handlers: Record<string, (file: unknown) => void> = {};
        ((engine as unknown as { app: { vault: { on: jest.Mock } } }).app.vault.on)
            .mockImplementation((event: string, fn: (file: unknown) => void) => { handlers[event] = fn; });
        engine.startWatching();
        await engine.syncAll(false, { asked: true });

        setFiles([{ path: 'Diary/a.md' }]);
        api.bulkSync.mockRejectedValueOnce(new Error('net::ERR_INTERNET_DISCONNECTED'));
        handlers['delete'](Object.assign(new (TFile as unknown as new () => TFile)(), { path: 'Diary/b.md' }));
        await engine.syncAll();                  // the delete fails
        expect(deletedPaths(api)).toEqual(['Diary/b.md']);
        expect(engine.getTrackedFileCount()).toBe(2);

        await engine.syncAll();                  // and is sent again
        expect(deletedPaths(api)).toEqual(['Diary/b.md', 'Diary/b.md']);
        expect(engine.getTrackedFileCount()).toBe(1);
    });
});

describe('the automatic sync', () => {
    it('stopping cancels the startup sync, so a burst of restarts syncs once', async () => {
        // ⭐ Fake timers decide when a sync STARTS; the test then awaits that
        // sync's own promise, so how long its I/O takes cannot change the
        // answer. Sabotage-checked (2026-10-27), each alone then restored:
        // - stop() without clearing initialSyncTimer → RED (the timer count;
        //   without that assertion it stayed green, since the callback's
        //   `!this.watching` check skips the sync, and only removing both
        //   went red, as two syncs started);
        // - startAutoSync not keeping its timer → RED (a sync starts early).
        // ⚠️ The callback's `!this.watching` check alone stays green: stop()
        // covers it. startAutoSync's own clearTimeout alone stays green here
        // too, since every restart here stops first; the next test covers it.
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        try {
            const { engine } = setup();
            const started = syncsStarted(engine);
            const syncs = jest.fn();
            engine.onSyncSucceeded = syncs;

            // Five settings saves a second apart, as typing a folder path does:
            // each one restarts the automatic sync.
            for (let i = 0; i < 5; i++) {
                engine.stopWatching();
                engine.startWatching();
                engine.startAutoSync();
                await jest.advanceTimersByTimeAsync(1000);
                expect(started).toHaveLength(0);       // no save's sync ran early
            }
            await jest.advanceTimersByTimeAsync(6000);
            expect(started).toHaveLength(1);           // one sync, 5 s after the last save
            await Promise.all(started);
            expect(syncs).toHaveBeenCalledTimes(1);    // and it finished

            engine.startAutoSync();
            engine.stopWatching();                     // stopped before its 5 s
            // Cancelled, not merely ignored when it fires: the callback's own
            // `!this.watching` check would hide a stop() that forgot the timer.
            expect(jest.getTimerCount()).toBe(0);
            await jest.advanceTimersByTimeAsync(6000);
            expect(started).toHaveLength(1);
            await Promise.all(started);
            expect(syncs).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });

    it('started again without a stop replaces the pending startup sync', async () => {
        // ⭐ Every caller today (main.ts::restartAutoSync) stops first, which
        // is why the test above cannot see startAutoSync's own clearTimeout.
        // This one restarts without a stop. Sabotage-checked (2026-10-27):
        // startAutoSync without that clearTimeout → RED on the timer count,
        // and, with that line deleted too, RED on a sync at the first start's
        // 5 s; restored → green.
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        try {
            const { engine } = setup();
            const started = syncsStarted(engine);
            engine.startWatching();

            engine.startAutoSync();
            await jest.advanceTimersByTimeAsync(1000);
            engine.startAutoSync();                    // again, still watching
            expect(jest.getTimerCount()).toBe(2);      // one startup sync + the interval

            await jest.advanceTimersByTimeAsync(4000); // the first start's 5 s
            expect(started).toHaveLength(0);
            await jest.advanceTimersByTimeAsync(1000); // the second start's 5 s
            expect(started).toHaveLength(1);
            await jest.advanceTimersByTimeAsync(6000);
            expect(started).toHaveLength(1);
            await Promise.all(started);
            engine.stopWatching();
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('a sync', () => {
    it('that sends nothing has not reached Pensio, unless it asks', async () => {
        const { engine, api } = setup();
        const succeeded = jest.fn();
        engine.onSyncSucceeded = succeeded;
        await engine.syncAll(false, { asked: true });
        const afterUpload = engine.getLastSyncTime();
        expect(succeeded).toHaveBeenLastCalledWith(true);

        const quiet = await engine.syncAll();    // nothing changed, nothing gone
        expect(quiet.contacted).toBe(false);
        expect(succeeded).toHaveBeenLastCalledWith(false);
        expect(engine.getLastSyncTime()).toBe(afterUpload);

        engine.needsContact = () => true;        // a problem is on screen
        const probed = await engine.syncAll();
        expect(api.getSyncStatus).toHaveBeenCalledTimes(1);
        expect(probed.contacted).toBe(true);
        expect(succeeded).toHaveBeenLastCalledWith(true);
    });

    it('stops at the first chunk that fails outright, instead of sending every other', async () => {
        const many = Array.from({ length: 160 }, (_, i) => ({ path: `Diary/${String(i).padStart(3, '0')}.md` }));
        const { engine, api } = setup(['Diary'], many);
        api.bulkSync.mockRejectedValue(Object.assign(new Error('Rate limit exceeded.'), { status: 429 }));

        await expect(engine.syncAll(false, { asked: true })).rejects.toThrow('Rate limit');

        expect(api.bulkSync).toHaveBeenCalledTimes(1);   // not 4: 160 notes, 50 a chunk
    });

    it('started while another runs joins it, and gets its real result', async () => {
        const { engine, api } = setup();
        let release: () => void = () => undefined;
        let uploading: () => void = () => undefined;
        const upload = new Promise<void>(resolve => { uploading = resolve; });
        api.bulkSync.mockImplementation(() => {
            uploading();
            return new Promise(resolve => { release = () => resolve(ok); });
        });

        const automatic = engine.syncAll();
        const pressed = engine.syncAll(false, { asked: true });
        // The upload is under way (and held) before it is let go.
        await upload;
        release();

        const [a, b] = await Promise.all([automatic, pressed]);
        expect(b).toBe(a);
        expect(b.synced).toBe(1);
        expect(api.bulkSync).toHaveBeenCalledTimes(1);
    });
});
