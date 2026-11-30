import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CameraBusy, CameraProtocolError, type CameraAdapter, type CardInventory, type Identity, type Media } from './camera.js';
import type { CameraConfig, EventKind, Settings } from './config.js';
import { ImportPaths, safeName } from './paths.js';
import type { Database } from './store.js';

export interface Transfer {
  id: string; camera: string; name: string; kind: string; model: string; media: string;
  fingerprint: string; status: string; attempts: number; retry: number; created: number;
  completed: number | null; duration: number | null; size: number | null; hash: string | null;
  verification: string | null; destination: string | null; partial: string | null;
  error: string | null; thumbnail: string | null;
}
interface CameraState {
  status: string; lastConnection?: number; lastSync?: number; identity?: Identity;
  manifest?: string;
  estimate?: { files: number; bytes: number; unknown: number };
  error?: string; next: number; failures: number; scanning?: boolean; scanRequested?: boolean;
  checkFilenames?: boolean; offlineSince?: number;
  standbyPending?: 'manual' | 'automatic'; standbyUntil?: number;
}
interface Inventory {
  files: Map<string,Media>; cards?: CardInventory[]; checkedAt: number; fullAt: number;
}
const reconnectRescan = 5 * 60_000;
const filenameRescan = 5 * 60_000;
const metadataRescan = 60 * 60_000;
const standbyQuietPeriod = 600_000;
const standbyTimeout = 15_000;
class IntegrityError extends Error {}
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const exists = async (path: string) => lstat(path).catch(error => {
  if (code(error) === 'ENOENT') return undefined;
  throw error;
});
const jitter = (delay: number) => Math.floor(delay * (0.8 + 0.4 * Math.random()));
function validMedia(media: Media) {
  if (!media || ![media.name,media.path,media.key,media.storage].every(value => typeof value==='string' && value.length>0 && value.length<=4096)) return false;
  return (media.size===undefined || (Number.isSafeInteger(media.size) && media.size>=0)) &&
    [media.captured,media.modified].every(timestamp=>timestamp===undefined ||
      (typeof timestamp==='string' && timestamp.length<=64 && Number.isFinite(Date.parse(timestamp)))) &&
    (media.sha256===undefined || (typeof media.sha256==='string' && /^[0-9a-f]{64}$/i.test(media.sha256)));
}
const hashString = (value: string) => createHash('sha256').update(value).digest('hex');
const seenInManifest = `EXISTS (
  SELECT 1 FROM sightings WHERE sightings.camera=transfers.camera AND sightings.manifest=?
  AND sightings.fingerprint=CASE WHEN transfers.fingerprint LIKE 'manual:%' THEN json_extract(transfers.media,'$.originalFingerprint') ELSE transfers.fingerprint END
)`;
const queuedFromManifest = `FROM transfers WHERE camera=? AND status='queued' AND ${seenInManifest}`;

export class Engine {
  readonly states = new Map<string, CameraState>();
  readonly active = new Map<string, { camera: string; name: string; kind: string; size: number | null; bytes: number; started: number }>();
  readonly tasks = new Set<Promise<void>>();
  readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private publication = Promise.resolve();
  private readonly alerts = new Map<string, number>();
  private readonly inventories = new Map<string,Inventory>();
  private readonly diagnostics = new Map<string,number>();
  constructor(readonly db: Database, readonly paths: ImportPaths,
    readonly config: () => {settings: Settings; cameras: CameraConfig[]},
    readonly adapter: (camera: CameraConfig) => CameraAdapter,
    readonly notify: (kind: EventKind, camera: string, message: string, eventId?: string) => void = () => {},
    readonly preview: (row: Transfer, adapter: CameraAdapter, media: Media, serial: string) => void = () => {},
    readonly cameraTransferLimit: (camera: CameraConfig) => number = camera => camera.concurrency,
    readonly previewPending: (camera: string) => boolean = () => false,
    readonly allowStandby: () => boolean = () => false) {}

  emit(kind: EventKind, camera: string, message: string, cooldown = 0, eventId?: string) {
    const key = camera + ':' + kind;
    if (cooldown && Date.now() - (this.alerts.get(key) ?? 0) < cooldown) return;
    this.alerts.set(key, Date.now());
    this.notify(kind, camera, message, eventId);
  }
  async recover() {
    for (;;) {
      const rows = this.db.prepare("SELECT * FROM transfers WHERE status IN ('downloading','publishing','cleanup') LIMIT 100").all() as Transfer[];
      if (!rows.length) return;
      for (const row of rows) {
        try {
          if (row.partial) await this.paths.directory(dirname(row.partial));
          if (row.destination) await this.paths.directory(dirname(row.destination));
          if (row.status === 'publishing' && row.destination && row.partial) {
            const partial = await exists(row.partial);
            const final = await exists(row.destination);
            if (partial && final && partial.isFile() && final.isFile() && final.ino === partial.ino && final.dev === partial.dev) {
              this.db.prepare("UPDATE transfers SET status='cleanup',completed=? WHERE id=?").run(Date.now(), row.id);
            } else if (!partial || final || partial.nlink > 1) {
              throw Error('Publication requires manual reconciliation');
            } else {
              // A link could have been published and subsequently moved across filesystems.
              throw Error('Publication requires manual reconciliation');
            }
          }
          if (row.partial) await unlink(row.partial).catch(error => { if (code(error) !== 'ENOENT') throw error; });
          this.db.prepare("UPDATE transfers SET status=CASE status WHEN 'cleanup' THEN 'done' ELSE 'queued' END,partial=NULL WHERE id=?").run(row.id);
        } catch {
          this.db.prepare("UPDATE transfers SET status=CASE status WHEN 'cleanup' THEN 'done' ELSE 'review' END, error=? WHERE id=?")
            .run('Inspect the staged and destination files before retrying', row.id);
        }
      }
    }
  }
  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
  }
  async stop() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await Promise.allSettled([...this.tasks]);
  }
  wake(id?: string) {
    for (const [key, state] of this.states) {
      if (!id || id === key) state.scanRequested = true;
    }
    this.tick();
  }
  retryFailed(id?: string) {
    const sql = `UPDATE transfers SET status='queued',attempts=0,retry=0,error=NULL
      WHERE status='failed' AND camera IN (SELECT id FROM cameras)`;
    const retried = (id ? this.db.prepare(sql+' AND id=? RETURNING camera').all(id) :
      this.db.prepare(sql+' RETURNING camera').all()) as {camera:string}[];
    for (const camera of new Set(retried.map(row=>row.camera))) {
      const state = this.states.get(camera);
      if (!state || state.scanning) continue;
      if (state.status !== 'connected') state.next = 0;
      else if (this.db.prepare(`SELECT 1 FROM transfers WHERE camera=? AND status='queued' AND NOT ${seenInManifest} LIMIT 1`)
        .get(camera,state.manifest ?? '')) state.checkFilenames = true;
    }
    if (retried.length) this.tick();
  }
  beginCameraDiagnostic(camera: string) {
    const state=this.states.get(camera);
    const quiet=this.db.prepare('SELECT 1 FROM camera_standby WHERE camera=? AND until>?').get(camera,Date.now());
    if (state?.standbyPending || quiet) return;
    this.diagnostics.set(camera,(this.diagnostics.get(camera)??0)+1);
    return () => {
      const remaining=(this.diagnostics.get(camera)??1)-1;
      if (remaining) this.diagnostics.set(camera,remaining);
      else this.diagnostics.delete(camera);
    };
  }
  private hasUnresolvedWork(camera: string) {
    return this.db.prepare(`SELECT 1 FROM transfers WHERE camera=?
      AND status IN ('queued','downloading','publishing','cleanup','failed','review') LIMIT 1`).get(camera);
  }
  requestStandby(camera: CameraConfig) {
    const state=this.states.get(camera.id);
    if (!this.allowStandby() || new URL(camera.address).protocol!=='https:' || !camera.enabled || camera.paused ||
        this.config().settings.paused || state?.status!=='connected' ||
        state.standbyPending || state.standbyUntil || this.hasUnresolvedWork(camera.id)) return false;
    state.standbyPending='manual';
    state.checkFilenames=true;
    this.tick();
    return true;
  }
  private async enterStandby(camera: CameraConfig, state: CameraState) {
    const signal=AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(standbyTimeout)]);
    const record=this.db.prepare(`INSERT INTO camera_standby VALUES (?,?,?)
      ON CONFLICT(camera) DO UPDATE SET until=excluded.until,acknowledged=excluded.acknowledged`);
    const started=Date.now();
    record.run(camera.id,started+standbyQuietPeriod+standbyTimeout,0);
    state.standbyUntil=started+standbyQuietPeriod+standbyTimeout;
    state.status='requesting standby';
    state.standbyPending=undefined;
    let acknowledged=false;
    try {
      const adapter=this.adapter(camera);
      if (!adapter.standby || new URL(camera.address).protocol!=='https:') throw new CameraProtocolError('Standby requires the Canon HTTPS adapter');
      await adapter.standby(signal);
      acknowledged=true;
    } catch (error) {
      state.error=error instanceof CameraProtocolError ? error.message : 'The camera did not confirm the standby request';
    }
    state.standbyUntil=Date.now()+standbyQuietPeriod;
    record.run(camera.id,state.standbyUntil,Number(acknowledged));
    state.status=acknowledged?'standby requested':'standby unconfirmed';
    state.offlineSince=started;
    state.failures=0;
    if (acknowledged) this.emit('standbyRequested',camera.id,camera.name+' · Standby requested');
  }
  track(action: Promise<void>) {
    const task = action.catch(() => this.emit('applicationError', '', 'A background operation failed', 60000));
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
  }
  tick() {
    if (this.shutdown.signal.aborted) return;
    const {settings, cameras} = this.config();
    const now = Date.now();
    if (settings.paused) return;
    const ids = new Set(cameras.map(c => c.id));
    for (const id of this.states.keys()) {
      if (ids.has(id)) continue;
      this.states.delete(id);
      this.inventories.delete(id);
      this.db.prepare('DELETE FROM sightings WHERE camera=?').run(id);
    }
    for (const key of this.alerts.keys()) if (!key.startsWith(':') && !ids.has(key.split(':')[0])) this.alerts.delete(key);
    for (const camera of cameras.sort((a,b) => b.priority - a.priority)) {
      if (!camera.enabled || camera.paused) continue;
      let state = this.states.get(camera.id);
      if (!state) {
        const sync = this.db.prepare('SELECT completed FROM camera_sync WHERE camera=?').get(camera.id) as {completed:number}|undefined;
        state = {status:'disconnected',next:0,failures:0,lastSync:sync?.completed};
        const quiet=this.db.prepare('SELECT until,acknowledged FROM camera_standby WHERE camera=?')
          .get(camera.id) as {until:number;acknowledged:number}|undefined;
        if (quiet) Object.assign(state,{status:quiet.acknowledged?'standby requested':'standby unconfirmed',standbyUntil:quiet.until});
        this.states.set(camera.id,state);
      }
      if (state.standbyUntil !== undefined) {
        if (state.standbyUntil > now) continue;
        this.db.prepare('DELETE FROM camera_standby WHERE camera=?').run(camera.id);
        Object.assign(state,{status:'disconnected',next:0,standbyUntil:undefined,error:undefined});
      }
      const current = [...this.active.values()].filter(a => a.camera === camera.id);
      if (current.some(active => now - active.started > 30 * 60000 && !active.bytes)) {
        this.emit('stalled', camera.id, 'A transfer has made no progress', 3600000);
      }
      if (state.scanning) continue;
      if (state.standbyPending==='automatic' && !camera.sleepAfterSync) state.standbyPending=undefined;
      if (state.standbyPending && state.status==='connected' && !state.checkFilenames && !state.scanRequested && !current.length) {
        if (!this.hasUnresolvedWork(camera.id)) {
          try { this.updateBatch(camera,settings,state,now); }
          catch { this.emit('applicationError',camera.id,'Could not persist batch status',60000); continue; }
          if (!state.standbyPending || this.db.prepare('SELECT 1 FROM batches WHERE camera=?').get(camera.id)) continue;
          if (this.previewPending(camera.id) || this.diagnostics.has(camera.id)) continue;
          // If finishing previews took a while, verify the card filenames again just before sleeping.
          const lastCheck=this.inventories.get(camera.id)?.checkedAt;
          if (lastCheck!==undefined && now-lastCheck>30_000) state.checkFilenames=true;
          else { this.track(this.enterStandby(camera,state)); continue; }
        }
        if (this.db.prepare("SELECT 1 FROM transfers WHERE camera=? AND status IN ('failed','review') LIMIT 1").get(camera.id)) {
          state.standbyPending=undefined;
        }
      }
      const scanDue = !current.length && (state.scanRequested ||
        (state.status === 'connected' && state.checkFilenames) || state.next <= now);
      const slots = Math.min(settings.concurrency - this.active.size, this.cameraTransferLimit(camera) - current.length);
      const canTransfer = state.status === 'connected' && !state.scanRequested;
      // A due poll can wait for ready work even when another camera holds all transfer slots.
      const limit = scanDue ? Math.max(1, slots) : slots;
      const rows = canTransfer && limit > 0 ? this.db.prepare(`SELECT * ${queuedFromManifest} AND retry<=? ORDER BY created LIMIT ?`)
        .all(camera.id, state.manifest ?? '', now, limit) as Transfer[] : [];
      const waitingForRetry = scanDue && !rows.length && canTransfer && state.checkFilenames &&
        this.db.prepare(`SELECT 1 ${queuedFromManifest} LIMIT 1`).get(camera.id,state.manifest ?? '');
      if (scanDue && !rows.length && !waitingForRetry) {
        const requested = state.scanRequested === true;
        state.scanRequested = false;
        state.scanning = true;
        this.track(this.scan(camera, settings, state, requested).finally(() => { state.scanning = false; }));
        continue;
      }
      if (!canTransfer) continue;
      try { this.updateBatch(camera,settings,state,now); }
      catch { this.emit('applicationError',camera.id,'Could not persist batch status',60000); }
      if (slots > 0) for (const row of rows) this.track(this.transfer(row, camera, settings));
    }
  }
  private updateBatch(camera: CameraConfig, settings: Settings, state: CameraState, now: number) {
    let batch = this.db.prepare('SELECT id,started FROM batches WHERE camera=?').get(camera.id) as {id:string;started:number}|undefined;
    if (!batch) {
      if (!this.db.prepare("SELECT 1 FROM transfers WHERE camera=? AND status='queued' LIMIT 1").get(camera.id)) return;
      batch = {id:randomUUID(),started:now};
      this.db.prepare('INSERT INTO batches VALUES (?,?,?)').run(batch.id,camera.id,batch.started);
    }
    this.db.prepare(`INSERT OR IGNORE INTO batch_members SELECT ?,id FROM transfers
      WHERE camera=? AND status IN ('queued','downloading','publishing','cleanup')`).run(batch.id,camera.id);
    const summary = this.db.prepare(`SELECT
      coalesce(sum(status IN ('queued','downloading','publishing','cleanup')),0) AS pending,
      coalesce(sum(status IN ('failed','missing','review','cancelled')),0) AS failed,
      coalesce(sum(status='done'),0) AS files,
      coalesce(sum(CASE WHEN status='done' THEN size END),0) AS bytes,
      max(max(coalesce(completed,created),retry)) AS touched
      FROM batch_members JOIN transfers ON transfers.id=batch_members.transfer WHERE batch_members.batch=?`).get(batch.id) as
      {pending:number;failed:number;files:number;bytes:number;touched:number|null};
    if (summary.pending || now - (summary.touched ?? batch.started) < settings.batchSeconds * 1000) return;
    // The durable notification outbox deduplicates a completion if a restart occurs during batch cleanup.
    if (summary.files || summary.failed) this.emit(summary.failed ? 'completedErrors' : 'completed',camera.id,
      camera.name + ' · ' + summary.files + ' imported · ' + summary.bytes + ' bytes · ' + Math.ceil((now-batch.started)/1000) + ' s · ' + summary.failed + ' errors',0,batch.id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO camera_sync VALUES (?,?) ON CONFLICT(camera) DO UPDATE SET completed=excluded.completed').run(camera.id,now);
      this.db.prepare('DELETE FROM batch_members WHERE batch=?').run(batch.id);
      this.db.prepare('DELETE FROM batches WHERE id=?').run(batch.id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    state.lastSync=now;
    if (summary.failed) state.standbyPending=undefined;
    if (summary.files && !summary.failed && camera.sleepAfterSync && this.allowStandby() &&
        new URL(camera.address).protocol==='https:' && !this.hasUnresolvedWork(camera.id)) state.standbyPending ??= 'automatic';
  }
  private confirmConnection(camera: CameraConfig, settings: Settings, state: CameraState, identity: Identity) {
    if (state.status !== 'connected') this.emit('connected', camera.id, camera.name + ' connected');
    const now = Date.now();
    Object.assign(state, {status:'connected',identity,lastConnection:now,offlineSince:undefined,failures:0,error:undefined,
      next:now+jitter((camera.poll ?? settings.poll)*1000)});
    if (identity.battery !== undefined && identity.battery <= settings.batteryThreshold) this.emit('lowBattery', camera.id, camera.name + ' battery is low', 3600000);
    if (identity.free !== undefined && identity.free < settings.cameraMinimumBytes) this.emit('cameraSpace', camera.id, camera.name + ' storage is low', 3600000);
  }
  async scan(camera: CameraConfig, settings: Settings, state: CameraState, requested = false) {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30 * 60000)]);
    const checkFilenames = state.checkFilenames;
    state.checkFilenames = false;
    try {
      const adapter = this.adapter(camera);
      const identity = await adapter.identify(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
      if (typeof identity.model !== 'string' || !identity.model || identity.model.length>128) throw new CameraProtocolError('Invalid camera identity');
      if (identity.serial !== camera.serial) throw new CameraProtocolError('Camera serial does not match configured identity');
      const previous = this.inventories.get(camera.id);
      const previousCards = previous?.cards;
      const cards = await adapter.cardInventory?.(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
      const now = Date.now();
      const sameSlots = cards !== undefined && previousCards !== undefined && cards.length === previousCards.length &&
        cards.every((card,index) => card.slot === previousCards[index].slot && card.capacity === previousCards[index].capacity);
      const offlineSince = state.offlineSince;
      const offline = offlineSince !== undefined;
      const full = requested || !previous || now - previous.fullAt >= metadataRescan ||
        (offline && (!sameSlots || now - offlineSince >= reconnectRescan)) ||
        (cards !== undefined && previousCards !== undefined && !sameSlots);
      if (!full && previous && (offline || (!checkFilenames && sameSlots && now - previous.checkedAt < filenameRescan &&
          cards.every((card,index) => card.count === previousCards[index].count)))) {
        identity.battery ??= state.identity?.battery;
        this.confirmConnection(camera,settings,state,identity);
        // Let the last complete inventory drive queued work before checking what changed.
        if (offline) {
          state.checkFilenames = checkFilenames;
          state.next = 0;
        }
        return;
      }
      const manifest = randomUUID();
      const estimate = {files:0,bytes:0,unknown:0};
      const files = adapter.listIncrementally ? new Map<string,Media>() : undefined;
      const listing = !full && previous && adapter.listIncrementally ? adapter.listIncrementally(signal,previous.files) : adapter.list(signal);
      // A partial listing can overwrite sightings. Use it only after a complete reconciliation.
      this.inventories.delete(camera.id);
      for await (const media of listing) {
        signal.throwIfAborted();
        if (!validMedia(media)) throw new CameraProtocolError('Invalid camera media metadata');
        files?.set(media.path,media);
        const kind = extname(media.name).slice(1).toLowerCase();
        if (!(camera.media ?? settings.media).some(type => type === kind)) continue;
        if (camera.mode === 'new' && !(Date.parse(media.captured ?? media.modified ?? '') >= camera.created)) continue;
        const fingerprint = hashString(JSON.stringify([identity.serial,media.storage,media.key,media.path,media.size,media.captured??media.modified,media.sha256]));
        const inserted = this.db.prepare(`INSERT OR IGNORE INTO transfers
          (id,camera,name,kind,model,media,fingerprint,status,created,size) VALUES (?,?,?,?,?,?,?,'queued',?,?)`)
          .run(randomUUID(),camera.id,media.name,kind,identity.model,JSON.stringify(media),fingerprint,Date.now(),media.size ?? null);
        this.db.prepare('INSERT INTO sightings VALUES (?,?,?) ON CONFLICT(camera,fingerprint) DO UPDATE SET manifest=excluded.manifest').run(camera.id,fingerprint,manifest);
        this.db.prepare("UPDATE transfers SET status='queued' WHERE camera=? AND fingerprint=? AND status IN ('missing','cancelled')").run(camera.id,fingerprint);
        if (inserted.changes) {
          estimate.files++; estimate.bytes += media.size ?? 0;
          if (media.size === undefined) estimate.unknown++;
        }
      }
      this.db.prepare('DELETE FROM sightings WHERE camera=? AND manifest<>?').run(camera.id,manifest);
      this.db.prepare(`UPDATE transfers SET status='queued' WHERE camera=? AND status='missing' AND fingerprint LIKE 'manual:%' AND EXISTS (
        SELECT 1 FROM sightings WHERE sightings.camera=transfers.camera AND sightings.fingerprint=json_extract(transfers.media,'$.originalFingerprint')
      )`).run(camera.id);
      this.db.prepare(`UPDATE transfers SET status='missing' WHERE camera=? AND status='queued' AND NOT EXISTS (
        SELECT 1 FROM sightings WHERE sightings.camera=transfers.camera AND sightings.fingerprint=CASE WHEN transfers.fingerprint LIKE 'manual:%' THEN json_extract(transfers.media,'$.originalFingerprint') ELSE transfers.fingerprint END
      )`).run(camera.id);
      if (files && this.states.get(camera.id) === state) {
        const checkedAt = Date.now();
        this.inventories.set(camera.id,{files,cards,checkedAt,fullAt:!full && previous ? previous.fullAt : checkedAt});
      }
      state.manifest = manifest;
      this.confirmConnection(camera,settings,state,identity);
      if (estimate.files || !state.estimate) state.estimate = estimate;
    } catch (error) {
      if (this.shutdown.signal.aborted) return;
      state.standbyPending=undefined;
      state.checkFilenames = checkFilenames;
      if (error instanceof CameraBusy) {
        Object.assign(state,{status:'busy',error:undefined,next:Date.now()+jitter((camera.poll??settings.poll)*1000)});
        return;
      }
      if (state.status === 'connected') this.emit('disconnected', camera.id, camera.name + ' disconnected');
      const protocol = error instanceof CameraProtocolError;
      if (protocol) this.emit('cameraError', camera.id, error.message, 3600000);
      state.error = protocol ? error.message : undefined;
      state.status = protocol ? 'error' : 'disconnected';
      state.offlineSince ??= Date.now();
      if (protocol) this.inventories.delete(camera.id);
      state.failures++;
      state.next = Date.now() + jitter(Math.min(900000, (camera.poll ?? settings.poll)*1000 * 2 ** Math.min(state.failures-1, 10)));
    }
  }
  async transfer(row: Transfer, camera: CameraConfig, settings: Settings) {
    const started = Date.now();
    const progress = { camera: camera.id, name: row.name, kind: row.kind, size:row.size, bytes:0, started };
    this.active.set(row.id, progress);
    let partial: string | undefined;
    let publishing = false;
    let destinationError = true;
    let releasePublication: (() => void) | undefined;
    try {
      this.db.prepare("UPDATE transfers SET status='downloading', attempts=attempts+1,error=NULL WHERE id=?").run(row.id);
      const media = JSON.parse(row.media) as Media;
      const base = await this.paths.directory(camera.destination ?? settings.destination);
      const layout = camera.layout ?? settings.layout;
      const timestamp = Date.parse(media.captured ?? media.modified ?? '');
      const date = new Date(Number.isFinite(timestamp) ? timestamp : row.created).toISOString().slice(0,10);
      const segments = layout === 'camera-date' ? [safeName(camera.name),date] : layout === 'camera' ? [safeName(camera.name)] : layout === 'date' ? [date] : [];
      let directory = base;
      for (const segment of segments) {
        directory = join(directory,segment);
        await mkdir(directory,{mode:0o750}).catch(error => { if (code(error) !== 'EEXIST') throw error; });
        await this.paths.directory(directory);
      }
      if (await this.paths.free(directory) < settings.minimumBytes + (row.size ?? 0)) {
        this.emit('nasSpace', camera.id, 'Destination storage is below its reserve', 3600000);
        throw Error('Insufficient destination space');
      }
      partial = join(directory,'.canon-' + row.id + '.partial');
      this.db.prepare('UPDATE transfers SET partial=? WHERE id=?').run(partial,row.id);
      destinationError = false;
      const adapter = this.adapter(camera);
      const signal = this.shutdown.signal;
      if ((await adapter.identify(AbortSignal.any([signal,AbortSignal.timeout(15000)]))).serial !== camera.serial) throw new CameraProtocolError('Camera identity changed before download');
      const source = await adapter.open(media,signal);
      const hash = createHash('sha256');
      let nextSpaceCheck = 64 * 1024 ** 2;
      const paths = this.paths;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          progress.bytes += chunk.length;
          if (row.size !== null && progress.bytes > row.size) { callback(new IntegrityError('Source exceeded advertised size')); return; }
          hash.update(chunk);
          if (progress.bytes < nextSpaceCheck) { callback(null,chunk); return; }
          nextSpaceCheck = progress.bytes + 64 * 1024 ** 2;
          void paths.free(directory).then(free => callback(free < settings.minimumBytes ? Object.assign(Error('Disk reserve exhausted'),{code:'ENOSPC'}) : null,chunk), callback);
        }
      });
      await pipeline(source,meter,createWriteStream(partial,{flags:'wx',mode:0o640}),{signal});
      if (row.size !== null && progress.bytes !== row.size) throw new IntegrityError('Download size did not match the source listing');
      const digest = hash.digest('hex');
      if (media.sha256 && digest !== media.sha256.toLowerCase()) throw new IntegrityError('Download SHA-256 did not match the source checksum');
      const verification = media.sha256 ? 'source-sha256' : row.size !== null ? 'source-size' : 'local-hash';
      // Serialize checksum lookup and publication so concurrent card copies cannot both win.
      const previous = this.publication;
      this.publication = new Promise<void>(resolve => { releasePublication = resolve; });
      await previous;
      const existing = this.db.prepare("SELECT destination FROM transfers WHERE camera=? AND hash=? AND status IN ('done','cleanup','duplicate') LIMIT 1")
        .get(camera.id,digest) as { destination: string } | undefined;
      if (existing && !row.fingerprint.startsWith('manual:')) {
        await unlink(partial);
        this.db.prepare("UPDATE transfers SET status='duplicate',hash=?,verification=?,size=?,duration=?,completed=?,destination=?,partial=NULL WHERE id=?")
          .run(digest,verification,progress.bytes,Date.now()-started,Date.now(),existing.destination,row.id);
        const state = this.states.get(camera.id);
        if (state && this.inventories.has(camera.id)) state.checkFilenames = true;
        return;
      }
      destinationError = true;
      const file = await open(partial,'r+');
      try { await file.sync(); } finally { await file.close(); }
      await this.paths.directory(directory);
      const sourceExtension = extname(row.name);
      const name = safeName(row.name.slice(0,row.name.length - sourceExtension.length)) + sourceExtension;
      const suffix = extname(name);
      const original = join(directory,name);
      for (let collision = 0; ; collision++) {
        const target = collision ? join(directory,name.slice(0,name.length-suffix.length)+'-'+row.id+(collision > 1 ? '-'+collision : '')+suffix) : original;
        this.db.prepare("UPDATE transfers SET status='publishing',destination=?,hash=?,verification=?,size=?,duration=? WHERE id=?")
          .run(target,digest,verification,progress.bytes,Date.now()-started,row.id);
        publishing = true;
        try { await link(partial,target); }
        catch (error) {
          if (code(error) === 'EEXIST') { publishing = false; continue; }
          throw error;
        }
        const folder = await open(directory,'r');
        try { await folder.sync(); } finally { await folder.close(); }
        this.db.prepare("UPDATE transfers SET status='cleanup',completed=? WHERE id=?").run(Date.now(),row.id);
        await unlink(partial);
        this.db.prepare("UPDATE transfers SET status='done',partial=NULL WHERE id=?").run(row.id);
        const state = this.states.get(camera.id);
        if (state && this.inventories.has(camera.id)) state.checkFilenames = true;
        this.preview({...row,destination:target},adapter,media,camera.serial);
        break;
      }
    } catch (error) {
      if (publishing) {
        this.db.prepare("UPDATE transfers SET status=CASE status WHEN 'cleanup' THEN 'done' ELSE 'review' END,error=? WHERE id=?")
          .run('Inspect publication state and staged file',row.id);
        this.emit('applicationError',camera.id,'An import requires publication review');
        return;
      }
      if (partial) await unlink(partial).catch(() => {});
      if (error instanceof CameraBusy && !this.shutdown.signal.aborted) {
        this.db.prepare("UPDATE transfers SET status='queued',attempts=attempts-1,retry=?,error=NULL,partial=NULL WHERE id=?")
          .run(Date.now()+jitter(10000),row.id);
        return;
      }
      const stopped = this.shutdown.signal.aborted;
      const exhausted = !stopped && row.attempts >= settings.retries;
      const disk = ['ENOSPC','EDQUOT','EACCES','EPERM','EROFS'].includes(code(error) ?? '');
      const message = stopped ? 'Service stopped' : disk || destinationError ? 'Destination unavailable or low on space' :
        error instanceof CameraProtocolError || error instanceof IntegrityError ? error.message : 'Camera transfer interrupted';
      this.db.prepare('UPDATE transfers SET status=?,attempts=attempts-?,retry=?,error=?,partial=NULL WHERE id=?')
        .run(exhausted?'failed':'queued',stopped?1:0,exhausted?0:Date.now()+jitter(Math.min(900000,5000*2**row.attempts)),message,row.id);
      if (exhausted) this.emit('transferFailed',camera.id,message,60000);
      if (disk || destinationError) this.emit('destination',camera.id,message,3600000);
      else if (!stopped && !(error instanceof IntegrityError)) {
        const state = this.states.get(camera.id);
        if (state) {
          state.status=error instanceof CameraProtocolError?'error':'disconnected';
          state.error=error instanceof CameraProtocolError?error.message:undefined;
          state.offlineSince ??= Date.now();
          if (error instanceof CameraProtocolError) this.inventories.delete(camera.id);
          state.next=Date.now()+5000;
        }
        this.emit(error instanceof CameraProtocolError?'cameraError':'interrupted',camera.id,message,60000);
      }
    } finally {
      releasePublication?.();
      this.active.delete(row.id);
    }
  }
}
