import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { DateTime } from 'luxon';
import { CONFIG, Config, decrypt, encrypt, hash, token } from './config.js';
import { Database } from './db.js';
import { timezone } from './extraction.js';
import { GmailExtraction } from './gmail-extraction.js';
import { readGmailMime } from './gmail-mime.js';
import { finishGmailDelivery, GmailResults, gmailDeliveryRetryDelay, logGmailDelivery,
  maxGmailDeliveryAttempts, messageIdPattern } from './gmail-results.js';
import { gmailForwarded, inspectGmailNotice, isGmailExplicitNonMovement } from './mail-rules.js';

const gmailScope = 'https://www.googleapis.com/auth/gmail.readonly';
const gmailRoot = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const maxRawSize = 1_500_000;
const maxReprocessAttempts = 5;
// Bump when extraction rules change: unresolved notices receive one new review.
export const gmailClassifierVersion = '2026-11-16.5';
const gmailReconciliationVersion = gmailClassifierVersion + ':recent';
const recoverableDeliveryErrors = ['webhook_timeout', 'webhook_unavailable', 'callback_timeout',
  'gmail_processing_failed', 'attempts_exhausted', 'extractor_unavailable', 'ollama_unavailable', 'invalid_model_output'];

class GoogleError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super('Google request failed');
  }
}

class GmailWebhookError extends Error {
  constructor(readonly reason: string, readonly terminal = false) { super(reason); }
}

export function gmailFailureDiagnostic(error: unknown) {
  if (error instanceof GoogleError) return { errorType: 'gmail_http', httpStatus: error.status };
  if (error instanceof GmailWebhookError) return { errorType: 'webhook', reason: error.reason };
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return { errorType: 'database', sqlState: code };
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) return { errorType: 'timeout' };
  return { errorType: 'processing' };
}

async function google<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000), redirect: 'error' });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new GoogleError(response.status, typeof body.error === 'string' ? body.error : body.error?.status);
  return body as T;
}

type Profile = { emailAddress: string; historyId: string };
type RawMessage = { id: string; raw: string; internalDate: string; labelIds?: string[]; snippet?: string };
type Tokens = { access_token: string; refresh_token?: string; scope?: string; expires_in?: number };
type History = { historyId: string; nextPageToken?: string; history?: { messagesAdded?: { message: { id: string } }[] }[] };
type Messages = { messages?: { id: string }[]; nextPageToken?: string };
type OAuthState = { verifier: string; expected_mailbox: string | null };
type Mailbox = {
  id: string; account_id: string; email: string; source: 'n8n' | 'oauth';
  state: 'active' | 'reconnect' | 'disconnected'; secret: string | null;
  history_id: string | null; linked_at: Date; last_synced_at: Date | null; sync_lease: string | null;
  generation: string;
  openai_consented_at: Date | null;
};
type Job = Mailbox & { delivery_id: string; message_id: string; attempts: number; reprocess_id: string | null;
  from_at: Date | null; to_at: Date | null; previous_attempts: number;
  previous_webhook_accepted_at: Date | null; previous_retry_requested_at: Date | null; last_error: string | null };
type Scan = Mailbox & { run_id: string; from_at: Date; to_at: Date; page_token: string | null; scan_attempts: number;
  automatic: boolean; classifier_version: string | null };
type Access = { token: string; expiresAt: number };
const isRevoked = (error: unknown) => error instanceof GoogleError && (error.code === 'invalid_grant' || error.status === 401);
const messageIds = (ids: string[]) => [...new Set(ids.filter(id => typeof id === 'string' && messageIdPattern.test(id)))];

@Injectable()
export class Gmail {
  private readonly accessTokens = new Map<string, { generation: string; access: Promise<Access> }>();

  constructor(
    @Inject(Database) private readonly db: Database, @Inject(CONFIG) private readonly config: Config,
    @Inject(GmailExtraction) private readonly extraction: GmailExtraction,
    @Inject(GmailResults) private readonly results: GmailResults,
  ) {}

  async list(accountId: string) {
    const { rows } = await this.db.query(
      'SELECT m.id,m.email,m.source,m.state,m.linked_at,m.last_synced_at,m.openai_consented_at IS NOT NULL AS openai_enabled,' +
      "($2::boolean AND m.source='oauth') AS openai_available," +
      'CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(' +
      "'from',r.from_at,'to',r.to_at,'finishedAt',r.finished_at,'failure',r.failure,'summary',COALESCE(r.summary,s.summary)," +
      "'scanning',r.scan_finished_at IS NULL,'queued',q.total,'retrying',q.attempted,'automatic',r.automatic) END AS reprocess," +
      "jsonb_build_object('queued',d.queued,'retrying',d.retrying,'failed',d.failed,'lastError',d.last_error) AS delivery " +
      'FROM mailboxes m LEFT JOIN LATERAL (SELECT * FROM gmail_reprocess_runs ' +
      'WHERE mailbox_id=m.id ORDER BY started_at DESC LIMIT 1) r ON true ' +
      'LEFT JOIN LATERAL (SELECT jsonb_object_agg(outcome,total) AS summary FROM (' +
      'SELECT outcome,count(*)::int AS total FROM gmail_reprocess_results WHERE run_id=r.id GROUP BY outcome) totals) s ON r.finished_at IS NULL ' +
      'LEFT JOIN LATERAL (SELECT count(*)::int AS total,count(*) FILTER (WHERE attempts>0)::int AS attempted ' +
      'FROM gmail_deliveries WHERE reprocess_id=r.id AND completed_at IS NULL) q ON r.finished_at IS NULL ' +
      'LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE completed_at IS NULL)::int AS queued,' +
      'count(*) FILTER (WHERE completed_at IS NULL AND (attempts>1 OR last_error IS NOT NULL))::int AS retrying,' +
      "count(*) FILTER (WHERE completed_at IS NOT NULL AND outcome='error')::int AS failed," +
      '(array_agg(last_error ORDER BY last_error_at DESC NULLS LAST) FILTER (WHERE last_error IS NOT NULL))[1] AS last_error ' +
      'FROM gmail_deliveries WHERE mailbox_id=m.id AND generation=m.generation) d ON true ' +
      'WHERE m.account_id=$1 ORDER BY m.linked_at DESC',
      [accountId, Boolean(this.config.OPENAI_API_KEY)],
    );
    return rows;
  }

  async setOpenAi(accountId: string, mailboxId: string, enabled: boolean) {
    if (enabled && !this.config.OPENAI_API_KEY) {
      throw new ServiceUnavailableException('OpenAI aún no está configurado en el servidor.');
    }
    const changed = await this.db.query(
      "UPDATE mailboxes SET openai_consented_at=CASE WHEN $3 THEN COALESCE(openai_consented_at,now()) END " +
      "WHERE id=$1 AND account_id=$2 AND source='oauth' AND (NOT $3 OR state='active')",
      [mailboxId, accountId, enabled],
    );
    if (!changed.rowCount) throw new NotFoundException('Buzón de Gmail activo no encontrado.');
  }

  async reprocessMonth(accountId: string, mailboxId: string, period: 'current' | 'previous' = 'current') {
    this.requireOAuth();
    return this.db.transaction(async client => {
      const { rows: [mailbox] } = await client.query<Pick<Mailbox, 'source' | 'state'>>(
        'SELECT source,state FROM mailboxes WHERE id=$1 AND account_id=$2 FOR UPDATE', [mailboxId, accountId],
      );
      if (!mailbox) throw new NotFoundException('Buzón no encontrado.');
      if (mailbox.source !== 'oauth' || mailbox.state !== 'active') {
        throw new ConflictException('Vincula el buzón con Google para revisar correos anteriores.');
      }
      const now = DateTime.now().setZone(timezone);
      const currentMonth = now.startOf('month');
      const from = period === 'previous' ? currentMonth.minus({ months: 1 }) : currentMonth;
      const to = period === 'previous' ? currentMonth : DateTime.max(now, from.plus({ milliseconds: 1 }));
      const { rows: [running] } = await client.query<{ id: string; from_at: Date; to_at: Date }>(
        'SELECT id,from_at,to_at FROM gmail_reprocess_runs WHERE mailbox_id=$1 AND finished_at IS NULL', [mailboxId],
      );
      if (running) {
        const coversPeriod = running.from_at.getTime() <= from.toMillis() &&
          (period === 'previous' ? running.to_at.getTime() >= to.toMillis() : running.to_at.getTime() > from.toMillis());
        if (coversPeriod) return { id: running.id };
        throw new ConflictException('Ya hay una revisión en curso. Espera a que termine para revisar otro periodo.');
      }
      const { rows: [run] } = await client.query<{ id: string }>(
        'INSERT INTO gmail_reprocess_runs (mailbox_id,from_at,to_at,classifier_version) VALUES ($1,$2,$3,$4) RETURNING id',
        [mailboxId, from.toJSDate(), to.toJSDate(), gmailClassifierVersion],
      );
      return run!;
    });
  }

  async reconcileOne() {
    if (!this.config.GOOGLE_CLIENT_ID || !this.config.GOOGLE_CLIENT_SECRET) return false;
    return this.db.transaction(async client => {
      const { rows: [mailbox] } = await client.query<{ id: string; linked_at: Date }>(
        "SELECT m.id,m.linked_at FROM mailboxes m WHERE m.source='oauth' AND m.state='active' " +
        'AND (m.reconciliation_due_at<=now() OR m.reconciliation_version IS DISTINCT FROM $1) ' +
        'AND NOT EXISTS (SELECT 1 FROM gmail_reprocess_runs r WHERE r.mailbox_id=m.id AND r.finished_at IS NULL) ' +
        'ORDER BY m.reconciliation_due_at FOR UPDATE OF m SKIP LOCKED LIMIT 1', [gmailReconciliationVersion],
      );
      if (!mailbox) return false;
      const now = DateTime.now().setZone(timezone);
      const linkedAt = DateTime.fromJSDate(mailbox.linked_at, { zone: timezone });
      const from = DateTime.min(now.startOf('month'), DateTime.max(now.minus({ days: 30 }), linkedAt));
      await client.query(
        'INSERT INTO gmail_reprocess_runs (mailbox_id,from_at,to_at,automatic,classifier_version) VALUES ($1,$2,$3,true,$4)',
        [mailbox.id, from.toJSDate(), DateTime.max(now, from.plus({ milliseconds: 1 })).toJSDate(),
          gmailClassifierVersion],
      );
      await client.query("UPDATE mailboxes SET reconciliation_due_at=now()+interval '1 day',reconciliation_version=$2 WHERE id=$1",
        [mailbox.id, gmailReconciliationVersion]);
      return true;
    });
  }

  async connectLegacy(accountId: string, accountEmail: string) {
    const address = this.config.LEGACY_GMAIL_ADDRESS?.toLowerCase();
    if (!address || address !== accountEmail) throw new NotFoundException('Buzón no disponible para esta cuenta.');
    const result = await this.db.query(
      "INSERT INTO mailboxes (account_id,email,source,state) VALUES ($1,$2,'n8n','active') " +
      "ON CONFLICT (email) DO UPDATE SET state='active',linked_at=CASE WHEN mailboxes.state='active' THEN mailboxes.linked_at ELSE now() END, " +
      "generation=CASE WHEN mailboxes.state='active' THEN mailboxes.generation ELSE gen_random_uuid() END " +
      "WHERE mailboxes.account_id=excluded.account_id AND mailboxes.source='n8n' RETURNING id,email,source,state",
      [accountId, address],
    );
    if (!result.rowCount) throw new ConflictException('Ese buzón ya tiene una vinculación OAuth.');
    return result.rows[0];
  }

  async authorize(accountId: string, session: string, mailboxId?: string, mobile = false) {
    this.requireOAuth();
    if (mobile && !this.config.secure) {
      throw new ServiceUnavailableException('La vinculación móvil de Gmail requiere HTTPS.');
    }
    if (mailboxId) {
      const mailbox = await this.find(accountId, mailboxId);
      if (mailbox.source !== 'oauth') throw new BadRequestException('Este buzón se administra desde n8n.');
    }
    const state = token();
    const verifier = token();
    const encryptedVerifier = encrypt(verifier, this.config.encryptionKey);
    if (mobile) {
      await this.db.query(
        'INSERT INTO mobile_gmail_oauth (state_hash,session_hash,verifier,expected_mailbox,expires_at) ' +
        "VALUES ($1,$2,$3,$4,now()+interval '10 minutes')",
        [hash(state), session, encryptedVerifier, mailboxId ?? null],
      );
    } else {
      await this.db.query(
        "INSERT INTO oauth_states VALUES ($1,$2,$3,$4,$5,now()+interval '10 minutes')",
        [hash(state), accountId, session, encryptedVerifier, mailboxId ?? null],
      );
    }
    const params = new URLSearchParams({
      client_id: this.config.GOOGLE_CLIENT_ID!, redirect_uri: this.redirectUri(mobile),
      response_type: 'code', access_type: 'offline', prompt: 'consent select_account',
      state, scope: gmailScope, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + params;
  }

  async callback(accountId: string, session: string, state: string, code: string) {
    this.requireOAuth();
    const result = await this.db.query<OAuthState>(
      'DELETE FROM oauth_states WHERE token_hash=$1 AND account_id=$2 AND session_hash=$3 AND expires_at>now() ' +
      'RETURNING verifier,expected_mailbox', [hash(state), accountId, session],
    );
    const authorization = result.rows[0];
    if (!authorization) throw new BadRequestException('La solicitud OAuth expiró o es inválida.');
    await this.link(accountId, session, authorization, code, false);
  }

  async mobileCallback(state: string, code?: string) {
    this.requireOAuth();
    const active = 'state_hash=$1 AND expires_at>now() AND receipt_hash IS NULL ' +
      'AND EXISTS (SELECT 1 FROM sessions s WHERE s.token_hash=session_hash AND s.expires_at>now())';
    if (!code) {
      const cancelled = await this.db.query('DELETE FROM mobile_gmail_oauth WHERE ' + active, [hash(state)]);
      if (!cancelled.rowCount) throw new BadRequestException('La solicitud OAuth expiró o es inválida.');
      return null;
    }
    const receipt = token();
    const updated = await this.db.query(
      "UPDATE mobile_gmail_oauth SET receipt_hash=$2,encrypted_code=$3,expires_at=LEAST(expires_at,now()+interval '2 minutes') WHERE " + active,
      [hash(state), hash(receipt), encrypt(code, this.config.encryptionKey)],
    );
    if (!updated.rowCount) throw new BadRequestException('La solicitud OAuth expiró o es inválida.');
    return receipt;
  }

  async completeMobile(accountId: string, session: string, receipt: string) {
    this.requireOAuth();
    const { rows: [authorization] } = await this.db.query<OAuthState & { encrypted_code: string }>(
      'DELETE FROM mobile_gmail_oauth WHERE receipt_hash=$1 AND session_hash=$2 AND expires_at>now() ' +
      'RETURNING verifier,expected_mailbox,encrypted_code', [hash(receipt), session],
    );
    if (!authorization) throw new BadRequestException('El comprobante de vinculación expiró o es inválido.');
    await this.link(accountId, session, authorization, decrypt(authorization.encrypted_code, this.config.encryptionKey), true);
  }

  private async link(accountId: string, session: string, authorization: OAuthState, code: string, mobile: boolean) {
    const started = new Date();
    let tokens: Tokens;
    let profile: Profile;
    try {
      tokens = await this.exchange({
        grant_type: 'authorization_code', code, redirect_uri: this.redirectUri(mobile),
        code_verifier: decrypt(authorization.verifier, this.config.encryptionKey),
      });
      if (!tokens.refresh_token || !tokens.scope?.split(' ').includes(gmailScope)) {
        throw new BadRequestException('Google debe conceder permiso de lectura y acceso sin conexión.');
      }
      profile = await this.request<Profile>('profile', tokens.access_token);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('Google no pudo completar la vinculación. Inicia el proceso de nuevo.');
    }
    const address = profile.emailAddress.toLowerCase();
    if (address === this.config.LEGACY_GMAIL_ADDRESS?.toLowerCase()) {
      throw new ConflictException('El buzón actual se vincula mediante su conexión existente en n8n.');
    }
    if (authorization.expected_mailbox && (await this.find(accountId, authorization.expected_mailbox)).email !== address) {
      throw new ConflictException('Selecciona el mismo buzón al reconectar.');
    }
    await this.db.transaction(async client => {
      const valid = await client.query(
        'SELECT 1 FROM sessions WHERE token_hash=$1 AND account_id=$2 AND expires_at>now() FOR SHARE',
        [session, accountId],
      );
      if (!valid.rowCount) throw new UnauthorizedException('Inicia sesión para continuar.');
      const { rows: [saved] } = await client.query<{ id: string; generation: string }>(
        "INSERT INTO mailboxes (account_id,email,source,state,secret,history_id,linked_at,last_synced_at) " +
        "VALUES ($1,$2,'oauth','active',$3,$4,$5,$5) " +
        "ON CONFLICT (email) DO UPDATE SET state='active',secret=excluded.secret, " +
        "history_id=CASE WHEN mailboxes.state='disconnected' THEN excluded.history_id ELSE COALESCE(mailboxes.history_id,excluded.history_id) END, " +
        "linked_at=CASE WHEN mailboxes.state='disconnected' THEN excluded.linked_at ELSE mailboxes.linked_at END, " +
        "last_synced_at=CASE WHEN mailboxes.state='disconnected' THEN excluded.last_synced_at ELSE mailboxes.last_synced_at END, " +
        "sync_due_at=now(),sync_lease=null,generation=gen_random_uuid(),reconciliation_due_at=now() " +
        "WHERE mailboxes.account_id=excluded.account_id AND mailboxes.source='oauth' RETURNING id,generation",
        [accountId, address, encrypt(tokens.refresh_token!, this.config.encryptionKey), profile.historyId, started],
      );
      if (!saved) throw new ConflictException('El buzón ya está asociado a otra cuenta.');
      await client.query(
        'UPDATE gmail_deliveries SET generation=$2,attempt_id=NULL,received_at=NULL,authenticated=NULL,forwarded=NULL,' +
        'webhook_accepted_at=NULL,retry_requested_at=NULL,attempts=0,due_at=now() ' +
        'WHERE mailbox_id=$1 AND generation<>$2 AND completed_at IS NULL', [saved.id, saved.generation],
      );
    });
  }

  async disconnect(accountId: string, id: string) {
    const mailbox = await this.db.transaction(async client => {
      const result = await client.query<Mailbox>('SELECT * FROM mailboxes WHERE id=$1 AND account_id=$2 FOR UPDATE', [id, accountId]);
      const row = result.rows[0];
      if (!row) throw new NotFoundException('Buzón no encontrado.');
      await client.query(
        "UPDATE mailboxes SET state='disconnected',secret=NULL,sync_lease=NULL,openai_consented_at=NULL,generation=gen_random_uuid() WHERE id=$1", [id],
      );
      await client.query('UPDATE gmail_deliveries SET completed_at=now(),attempt_id=NULL ' +
        'WHERE mailbox_id=$1 AND completed_at IS NULL', [id]);
      await client.query(
        "UPDATE gmail_reprocess_runs SET failure='mailbox_unavailable',scan_finished_at=now(),scan_lease=NULL " +
        'WHERE mailbox_id=$1 AND finished_at IS NULL', [id],
      );
      await client.query(
        "UPDATE notices SET status='error',reason='mailbox_disconnected',payload=NULL,lease=NULL,completed_at=now() " +
        "WHERE mailbox_id=$1 AND status='processing'", [id],
      );
      return row;
    });
    this.accessTokens.delete(id);
    if (mailbox.secret) {
      const params = new URLSearchParams({ token: decrypt(mailbox.secret, this.config.encryptionKey) });
      const result = await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST', body: params, redirect: 'error', signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (!result || (!result.ok && result.status !== 400)) return { state: 'disconnected', providerRevoked: false };
    }
    return { state: 'disconnected', providerRevoked: true };
  }

  async pollOne() {
    if (!this.config.GOOGLE_CLIENT_ID || !this.config.GOOGLE_CLIENT_SECRET) return false;
    const lease = randomUUID();
    const { rows: [mailbox] } = await this.db.query<Mailbox>(
      "UPDATE mailboxes SET sync_due_at=now()+interval '2 minutes',sync_lease=$1 " +
      "WHERE id=(SELECT id FROM mailboxes WHERE source='oauth' AND state='active' AND sync_due_at<=now() " +
      'ORDER BY sync_due_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *', [lease],
    );
    if (!mailbox) return false;
    try {
      const access = await this.accessToken(mailbox);
      const watermark = new Date();
      const cursor = await this.sync(mailbox, access);
      await this.db.query(
        "UPDATE mailboxes SET history_id=$3,last_synced_at=$4,sync_due_at=now()+interval '1 minute',sync_lease=NULL " +
        "WHERE id=$1 AND sync_lease=$2 AND state='active'", [mailbox.id, lease, cursor, watermark],
      );
    } catch (error) {
      const revoked = isRevoked(error);
      if (revoked) this.accessTokens.delete(mailbox.id);
      await this.db.query(
        "UPDATE mailboxes SET state=CASE WHEN $3 THEN 'reconnect' ELSE state END,sync_due_at=now()+interval '1 minute'," +
        'sync_lease=NULL WHERE id=$1 AND sync_lease=$2', [mailbox.id, lease, revoked],
      );
      if (!revoked) console.warn('Gmail sync will retry');
    }
    return true;
  }

  private async sync(mailbox: Mailbox, access: string) {
    if (mailbox.history_id) {
      try {
        let pageToken = '';
        let cursor = mailbox.history_id;
        do {
          const params = new URLSearchParams({ startHistoryId: mailbox.history_id, historyTypes: 'messageAdded', maxResults: '100' });
          if (pageToken) params.set('pageToken', pageToken);
          const result = await this.request<History>('history?' + params, access);
          await this.enqueue(mailbox, result.history?.flatMap(item => item.messagesAdded?.map(value => value.message.id) ?? []) ?? []);
          cursor = result.historyId;
          pageToken = result.nextPageToken ?? '';
        } while (pageToken);
        return cursor;
      } catch (error) {
        if (!(error instanceof GoogleError) || error.status !== 404) throw error;
      }
    }
    const baseline = await this.request<Profile>('profile', access);
    const boundary = Math.max(mailbox.linked_at.getTime(), (mailbox.last_synced_at?.getTime() ?? 0) - 86_400_000);
    let pageToken = '';
    do {
      const params = new URLSearchParams({ q: 'after:' + (Math.floor(boundary / 1000) - 1), maxResults: '100' });
      if (pageToken) params.set('pageToken', pageToken);
      const result = await this.request<Messages>('messages?' + params, access);
      await this.enqueue(mailbox, (result.messages ?? []).map(item => item.id));
      pageToken = result.nextPageToken ?? '';
    } while (pageToken);
    return baseline.historyId;
  }

  private async enqueue(mailbox: Mailbox, ids: string[]) {
    const distinct = messageIds(ids);
    if (!distinct.length) return;
    await this.db.transaction(async client => {
      const active = await client.query("SELECT 1 FROM mailboxes WHERE id=$1 AND generation=$2 AND sync_lease=$3 AND state='active' FOR UPDATE",
        [mailbox.id, mailbox.generation, mailbox.sync_lease]);
      if (!active.rowCount) return;
      await client.query(
        'INSERT INTO gmail_deliveries (mailbox_id,generation,message_id,classifier_version) ' +
        'SELECT $1,$2,ids.message_id,$4 FROM unnest($3::text[]) AS ids(message_id) ' +
        'WHERE NOT EXISTS (SELECT 1 FROM notices n WHERE n.mailbox_id=$1 AND n.message_id=ids.message_id) ' +
        'ON CONFLICT (mailbox_id,generation,message_id) DO NOTHING', [mailbox.id, mailbox.generation, distinct, gmailClassifierVersion],
      );
    });
  }

  async scanReprocessPage() {
    await this.db.query(
      "UPDATE gmail_reprocess_runs r SET failure='mailbox_unavailable',scan_finished_at=now(),scan_lease=NULL " +
      "FROM mailboxes m WHERE m.id=r.mailbox_id AND m.state<>'active' AND r.finished_at IS NULL AND r.failure IS NULL",
    );
    await this.db.query(
      'WITH finished AS (UPDATE gmail_reprocess_runs r SET finished_at=clock_timestamp(),summary=COALESCE((' +
      'SELECT jsonb_object_agg(outcome,total) FROM (SELECT outcome,count(*)::int AS total FROM gmail_reprocess_results ' +
      "WHERE run_id=r.id GROUP BY outcome) counts),'{}'::jsonb) " +
      'WHERE r.finished_at IS NULL AND r.scan_finished_at IS NOT NULL AND ' +
      "(r.failure='mailbox_unavailable' OR NOT EXISTS (SELECT 1 FROM gmail_deliveries d WHERE d.reprocess_id=r.id AND d.completed_at IS NULL)) " +
      'RETURNING r.id) DELETE FROM gmail_reprocess_results x USING finished f WHERE x.run_id=f.id',
    );
    if (!this.config.GOOGLE_CLIENT_ID || !this.config.GOOGLE_CLIENT_SECRET) return false;
    const lease = randomUUID();
    const { rows: [scan] } = await this.db.query<Scan>(
      'WITH claimed AS (UPDATE gmail_reprocess_runs SET scan_lease=$1,scan_attempts=scan_attempts+1,' +
      "scan_due_at=now()+interval '1 minute' WHERE id=(" +
      'SELECT r.id FROM gmail_reprocess_runs r JOIN mailboxes m ON m.id=r.mailbox_id ' +
      "WHERE r.scan_finished_at IS NULL AND r.scan_due_at<=now() AND m.state='active' " +
      'ORDER BY r.scan_due_at FOR UPDATE OF r SKIP LOCKED LIMIT 1) RETURNING *) ' +
      'SELECT m.*,r.id AS run_id,r.from_at,r.to_at,r.page_token,r.scan_attempts,r.automatic,r.classifier_version ' +
      'FROM claimed r JOIN mailboxes m ON m.id=r.mailbox_id',
      [lease],
    );
    if (!scan) return false;
    try {
      const access = await this.accessToken(scan);
      const from = Math.floor(scan.from_at.getTime() / 1000) - 1;
      const to = Math.ceil(scan.to_at.getTime() / 1000);
      const query = new URLSearchParams({ q: 'after:' + from + ' before:' + to + ' -in:sent -in:drafts', maxResults: '100' });
      if (scan.page_token) query.set('pageToken', scan.page_token);
      const page = await this.request<Messages>('messages?' + query, access);
      await this.enqueueReprocessPage(scan, lease, messageIds((page.messages ?? []).map(message => message.id)), page.nextPageToken);
    } catch (error) {
      const revoked = isRevoked(error);
      if (revoked) {
        this.accessTokens.delete(scan.id);
        await this.db.query("UPDATE mailboxes SET state='reconnect',sync_lease=NULL WHERE id=$1 AND generation=$2 AND state='active'",
          [scan.id, scan.generation]);
      }
      const failure = revoked ? 'mailbox_unavailable' : scan.scan_attempts >= maxReprocessAttempts ? 'gmail_list_failed' : null;
      await this.db.query(
        "UPDATE gmail_reprocess_runs SET scan_lease=NULL,scan_due_at=now()+interval '30 seconds'," +
        'failure=$3,scan_finished_at=CASE WHEN $3::text IS NOT NULL THEN now() END WHERE id=$1 AND scan_lease=$2',
        [scan.run_id, lease, failure],
      );
    }
    return true;
  }

  private async enqueueReprocessPage(scan: Scan, lease: string, ids: string[], next?: string) {
    await this.db.transaction(async client => {
      const active = await client.query(
        "SELECT 1 FROM mailboxes WHERE id=$1 AND generation=$2 AND state='active' FOR UPDATE", [scan.id, scan.generation],
      );
      if (!active.rowCount) return;
      const saved = await client.query(
        'UPDATE gmail_reprocess_runs SET page_token=$3,scan_lease=NULL,scan_attempts=0,scan_due_at=now(),' +
        'scan_finished_at=CASE WHEN $3::text IS NULL THEN now() END WHERE id=$1 AND scan_lease=$2 AND finished_at IS NULL',
        [scan.run_id, lease, next ?? null],
      );
      if (!saved.rowCount || !ids.length) return;
      await client.query(
        'WITH candidates AS (SELECT ids.message_id, (CASE WHEN $7::boolean THEN ' +
        "CASE WHEN n.status='registered' AND t.id IS NOT NULL THEN " +
        "n.reason='user_confirmed' OR (n.date_source IS NOT NULL AND n.transaction_time IS NOT NULL AND n.reported_institution IS NOT NULL " +
        "AND (t.payment_method IS NOT NULL OR t.direction='income')) OR " +
        '(d.id IS NOT NULL AND (d.completed_at IS NULL OR d.classifier_version IS NOT DISTINCT FROM $6)) ELSE ' +
        "COALESCE(n.status NOT IN ('pending','error'),false) OR t.id IS NOT NULL OR " +
        "COALESCE(d.outcome IN ('registered','ignored','skipped'),false) OR " +
        '(d.id IS NOT NULL AND d.completed_at IS NULL) OR ' +
        "(d.outcome='pending' AND d.classifier_version IS NOT DISTINCT FROM $6) OR " +
        "(d.outcome='error' AND (d.due_at>now() OR (d.classifier_version IS NOT DISTINCT FROM $6 AND " +
        "(d.recovery_count>=2 OR d.last_error IS NOT NULL AND NOT (split_part(d.last_error,':',1)=ANY($8::text[])))))) END " +
        "ELSE CASE WHEN n.status='registered' AND t.id IS NOT NULL THEN " +
        "(n.reason='user_confirmed' OR (n.date_source IS NOT NULL AND n.transaction_time IS NOT NULL AND n.reported_institution IS NOT NULL " +
        "AND (t.payment_method IS NOT NULL OR t.direction='income'))) " +
        "ELSE n.status NOT IN ('pending','error') OR t.id IS NOT NULL END END OR d.received_at>=$5) AS skip " +
        'FROM unnest($4::text[]) AS ids(message_id) LEFT JOIN notices n ON n.mailbox_id=$1 AND n.message_id=ids.message_id ' +
        'LEFT JOIN transactions t ON t.notice_id=n.id ' +
        'LEFT JOIN gmail_deliveries d ON d.mailbox_id=$1 AND d.generation=$2 AND d.message_id=ids.message_id ' +
        'WHERE NOT EXISTS (SELECT 1 FROM gmail_reprocess_results r WHERE r.run_id=$3 AND r.message_id=ids.message_id)),' +
        "skipped AS (INSERT INTO gmail_reprocess_results (run_id,message_id,outcome) SELECT $3,message_id,'skipped' " +
        'FROM candidates WHERE skip AND NOT $7::boolean ON CONFLICT DO NOTHING) ' +
        'INSERT INTO gmail_deliveries (mailbox_id,generation,message_id,reprocess_id,classifier_version) ' +
        'SELECT $1,$2,message_id,$3,$6 FROM candidates WHERE skip IS NOT TRUE ' +
        'ON CONFLICT (mailbox_id,generation,message_id) DO UPDATE SET reprocess_id=excluded.reprocess_id,' +
        'accepted_at=CASE WHEN gmail_deliveries.completed_at IS NOT NULL THEN excluded.accepted_at ELSE gmail_deliveries.accepted_at END,' +
        'attempts=0,attempt_id=NULL,authenticated=NULL,forwarded=NULL,webhook_accepted_at=NULL,retry_requested_at=NULL,' +
        'recovery_count=CASE WHEN $7::boolean AND gmail_deliveries.classifier_version IS NOT DISTINCT FROM $6 ' +
        "AND gmail_deliveries.outcome='error' THEN gmail_deliveries.recovery_count+1 ELSE 0 END," +
        'classifier_version=$6,outcome=NULL,due_at=now(),completed_at=NULL ' +
        'WHERE gmail_deliveries.reprocess_id IS DISTINCT FROM excluded.reprocess_id',
        [scan.id, scan.generation, scan.run_id, ids, scan.to_at, scan.classifier_version ?? gmailClassifierVersion,
          scan.automatic, recoverableDeliveryErrors],
      );
    });
  }

  async dispatchOne() {
    if (!this.config.GOOGLE_CLIENT_ID || !this.config.GOOGLE_CLIENT_SECRET) return false;
    const attemptId = randomUUID();
    const startedAt = new Date();
    const { rows: [job] } = await this.db.query<Job>(
      'WITH next AS (SELECT d.id,d.attempts,d.webhook_accepted_at,d.retry_requested_at ' +
      'FROM gmail_deliveries d JOIN mailboxes m ON m.id=d.mailbox_id ' +
      "WHERE d.completed_at IS NULL AND d.due_at<=now() AND m.state='active' AND m.source='oauth' AND m.generation=d.generation " +
      'ORDER BY d.due_at FOR UPDATE OF d SKIP LOCKED LIMIT 1), ' +
      'claim AS (UPDATE gmail_deliveries d SET attempt_id=$1,attempts=LEAST(d.attempts+1,$2),' +
      'received_at=NULL,authenticated=NULL,forwarded=NULL,webhook_accepted_at=NULL,retry_requested_at=NULL,' +
      "due_at=now()+interval '3 minutes' FROM next WHERE d.id=next.id RETURNING d.*," +
      'next.attempts AS previous_attempts,next.webhook_accepted_at AS previous_webhook_accepted_at,' +
      'next.retry_requested_at AS previous_retry_requested_at) ' +
      'SELECT m.*,claim.id AS delivery_id,claim.message_id,claim.attempts,claim.reprocess_id,r.from_at,r.to_at,' +
      'claim.previous_attempts,claim.previous_webhook_accepted_at,claim.previous_retry_requested_at,claim.last_error ' +
      'FROM claim JOIN mailboxes m ON m.id=claim.mailbox_id LEFT JOIN gmail_reprocess_runs r ON r.id=claim.reprocess_id',
      [attemptId, maxGmailDeliveryAttempts],
    );
    if (!job) return false;
    const callbackTimedOut = job.previous_retry_requested_at ? null : job.previous_webhook_accepted_at;
    if (callbackTimedOut) {
      logGmailDelivery('retry_due', 'callback_timeout', job.previous_attempts, callbackTimedOut);
      await this.db.query("UPDATE gmail_deliveries SET last_error='callback_timeout',last_error_at=clock_timestamp() " +
        'WHERE id=$1 AND attempt_id=$2 AND completed_at IS NULL', [job.delivery_id, attemptId]);
    }
    let stage = 'attempt_limit';
    try {
      if (job.previous_attempts >= maxGmailDeliveryAttempts) {
        await this.closeDelivery(job, attemptId, 'error', callbackTimedOut ? 'callback_timeout' : job.last_error ?? 'attempts_exhausted');
        logGmailDelivery('retry_exhausted', callbackTimedOut ? 'callback_timeout' : 'attempts_exhausted', job.attempts, startedAt);
        return true;
      }
      stage = 'gmail_access';
      const access = await this.accessToken(job);
      stage = 'gmail_read';
      const message = await this.request<RawMessage>('messages/' + encodeURIComponent(job.message_id) + '?format=raw', access);
      const received = new Date(/^\d+$/.test(message.internalDate) ? Number(message.internalDate) : NaN);
      const from = job.from_at ?? job.linked_at;
      if (!Number.isFinite(+received) || received < from || (job.to_at && received >= job.to_at)) {
        await this.closeDelivery(job, attemptId, 'skipped');
        logGmailDelivery('skipped', 'received_outside_window', job.attempts, startedAt);
        return true;
      }
      if (message.id !== job.message_id ||
          typeof message.raw !== 'string' || !message.raw.length || message.raw.length > maxRawSize ||
          !/^[A-Za-z0-9_-]+={0,2}$/.test(message.raw)) {
        await this.closeDelivery(job, attemptId, 'error', 'invalid_gmail_message');
        logGmailDelivery('error', 'invalid_gmail_message', job.attempts, startedAt);
        return true;
      }
      stage = 'mime';
      const { email, authenticated, alternative } = await readGmailMime(Buffer.from(message.raw, 'base64url'),
        Array.isArray(message.labelIds) ? message.labelIds : [], typeof message.snippet === 'string' ? message.snippet : '');
      const forwarded = gmailForwarded(email.subject, email.text) ||
        (alternative !== undefined && gmailForwarded(email.subject, alternative));
      stage = 'bind_delivery';
      const bound = await this.db.query<{ openai_enabled: boolean }>(
        'UPDATE gmail_deliveries d SET received_at=$3,authenticated=$4,forwarded=$5 ' +
        'FROM mailboxes m WHERE d.id=$1 AND d.attempt_id=$2 ' +
        "AND d.completed_at IS NULL AND m.id=d.mailbox_id AND m.generation=d.generation AND m.state='active' " +
        'RETURNING m.openai_consented_at IS NOT NULL AS openai_enabled',
        [job.delivery_id, attemptId, received, authenticated, forwarded],
      );
      if (!bound.rowCount) return true;
      const identity = { deliveryId: job.delivery_id, attemptId, messageId: job.message_id, receivedAt: received.toISOString() };
      const useOpenAi = bound.rows[0].openai_enabled && Boolean(this.config.OPENAI_API_KEY);
      // Some messages include a plain-text alternative that contains only a notice to view the HTML.
      // Parse both versions independently so dates, amounts and cards are not mixed across versions.
      let selected = email;
      stage = 'classification';
      let classification = await this.extraction.classify(selected, false, authenticated, identity.receivedAt);
      if (alternative !== undefined) {
        const alternate = { ...email, text: alternative };
        const alternateResult = await this.extraction.classify(alternate, false, authenticated, identity.receivedAt);
        const readable = classification.status !== 'ignored' ? classification : alternateResult;
        const primaryNonMovement = isGmailExplicitNonMovement(email.subject, email.text);
        const alternateNonMovement = isGmailExplicitNonMovement(alternate.subject, alternate.text);
        if (readable.status !== 'ignored' && (primaryNonMovement || alternateNonMovement)) {
          // A broken/plain preview of an offer can contain an amount without showing any cash flow.
          // Retain a conflict only when a part independently describes a completed operation, even
          // if its amount/date is incomplete. Never combine fields from different MIME versions.
          const hasOperation = (body: string, result: typeof classification, nonMovement: boolean) =>
            !nonMovement && (result.status === 'registered' || result.status === 'pending' &&
              (result.evidence?.direction != null || inspectGmailNotice({ subject: email.subject, body }).hasCompletion));
          if (!hasOperation(email.text, classification, primaryNonMovement) &&
              !hasOperation(alternate.text, alternateResult, alternateNonMovement)) {
            stage = 'store_mime_non_movement';
            await this.results.save({ source: 'oauth', ...identity, status: 'ignored' }, { explicitNonMovement: true });
            return true;
          }
          stage = 'store_mime_conflict';
          await this.results.save({ source: 'oauth', ...identity, provider: readable.provider, forwarded: readable.forwarded,
            status: 'pending', reason: 'unconfirmed_extraction', confidence: 0 });
          return true;
        }
        const primaryEvidence = classification.status === 'registered' ? classification.movement :
          classification.status === 'pending' ? classification.evidence : undefined;
        const alternateEvidence = alternateResult.status === 'registered' ? alternateResult.movement :
          alternateResult.status === 'pending' ? alternateResult.evidence : undefined;
        const primaryReception = primaryEvidence && 'dateSource' in primaryEvidence && primaryEvidence.dateSource === 'received_at';
        const alternateReception = alternateEvidence && 'dateSource' in alternateEvidence && alternateEvidence.dateSource === 'received_at';
        const fundamentalFields = ['amountMinor', 'currency', 'date', 'direction'] as const;
        const detailFields = ['paymentMethod', 'transactionTime', 'cardType', 'cardLast4', 'reportedInstitution'] as const;
        if (primaryEvidence && alternateEvidence && fundamentalFields.some(key =>
          (key !== 'date' || !primaryReception && !alternateReception) &&
          primaryEvidence[key] != null && alternateEvidence[key] != null && primaryEvidence[key] !== alternateEvidence[key])) {
          stage = 'store_mime_conflict';
          if (readable.status !== 'ignored') await this.results.save({ source: 'oauth', ...identity,
            provider: readable.provider, forwarded: readable.forwarded,
            status: 'pending', reason: 'unconfirmed_extraction', confidence: 0 });
          return true;
        }
        const primaryCore = fundamentalFields.filter(key => (key !== 'date' || !primaryReception) && primaryEvidence?.[key] != null).length;
        const alternateCore = fundamentalFields.filter(key => (key !== 'date' || !alternateReception) && alternateEvidence?.[key] != null).length;
        const primaryDetails = detailFields.filter(key => (key !== 'transactionTime' || !primaryReception) && primaryEvidence?.[key] != null).length;
        const alternateDetails = detailFields.filter(key => (key !== 'transactionTime' || !alternateReception) && alternateEvidence?.[key] != null).length;
        // Purpose-review results can have no unconfirmedFields even when their literal evidence is incomplete.
        // Pick one complete body; never assemble an amount from one MIME part and a date from another.
        const richerPending = classification.status === 'pending' && alternateResult.status === 'pending' &&
          (alternateCore > primaryCore || alternateCore === primaryCore &&
            (alternateDetails > primaryDetails || alternateDetails === primaryDetails &&
              (classification.unconfirmedFields?.length ?? 0) > (alternateResult.unconfirmedFields?.length ?? 0)));
        if ((classification.status === 'ignored' && alternateResult.status !== 'ignored') ||
            (classification.status !== 'registered' && alternateResult.status === 'registered') ||
            richerPending) {
          selected = alternate;
          classification = alternateResult;
        } else if (classification.status === 'registered' && alternateResult.status === 'registered') {
          const plainReferences = classification.references ?? [];
          const htmlReferences = alternateResult.references ?? [];
          if (primaryReception && !alternateReception || primaryReception === alternateReception && alternateDetails > primaryDetails) {
            selected = alternate;
            classification = alternateResult;
          }
          const references = plainReferences.length && htmlReferences.length
            ? plainReferences.filter(ref => htmlReferences.includes(ref)) : [...plainReferences, ...htmlReferences];
          classification = { ...classification, references: references.length ? references : undefined,
            categoryFromPseConcept: references.some(ref => ref.startsWith('pse:')) ? classification.categoryFromPseConcept : undefined };
        }
      }
      if (job.reprocess_id && authenticated && !forwarded && classification.status === 'pending' && classification.provider !== 'other') {
        stage = 'find_existing';
        const prior = await this.db.query(
          "SELECT 1 FROM notices n JOIN transactions t ON t.notice_id=n.id WHERE n.mailbox_id=$1 AND n.message_id=$2 AND n.status='registered'",
          [job.id, job.message_id],
        );
        if (prior.rowCount) {
          // The result service compares the immutable financial values before filling missing bank metadata.
          stage = 'enrich_existing';
          await this.results.save({ source: 'oauth', ...identity, ...classification }, { verifiedBank: true });
          return true;
        }
      }
      // These outcomes come from a rule that no model can override: untrusted/forwarded
      // senders, conflicting evidence, or receipt copies without an independent operation.
      // Persist their evidence immediately instead of making it depend on model availability.
      const localReview = classification.status === 'pending' &&
        (classification.reason === 'unconfirmed_extraction' || 'avalCopy' in classification);
      if (useOpenAi && classification.status === 'pending' && !localReview) {
        stage = 'openai';
        classification = await this.extraction.classify(selected, true, authenticated, identity.receivedAt);
      }
      if (localReview || useOpenAi || !this.config.N8N_GMAIL_WEBHOOK_URL || classification.status === 'registered' ||
          classification.status === 'ignored') {
        stage = 'store_result';
        await this.results.save({ source: 'oauth', ...identity, ...classification },
          {
            verifiedBank: authenticated && classification.status === 'registered' && !classification.forwarded && classification.provider !== 'other',
            explicitNonMovement: classification.status === 'ignored' &&
              (isGmailExplicitNonMovement(email.subject, email.text) ||
                alternative !== undefined && isGmailExplicitNonMovement(email.subject, alternative)),
          });
      } else {
        stage = 'reserve_classifier';
        if (!await this.reserveClassifier(job.delivery_id, attemptId)) return true;
        stage = 'n8n_delivery';
        await this.deliverToN8n(this.config.N8N_GMAIL_WEBHOOK_URL, { ...identity, ...selected, authenticated, forwarded });
        logGmailDelivery('accepted', undefined, job.attempts, startedAt);
      }
    } catch (error) {
      const diagnostic = gmailFailureDiagnostic(error);
      const code = 'sqlState' in diagnostic ? ':' + diagnostic.sqlState :
        'httpStatus' in diagnostic ? ':http_' + diagnostic.httpStatus : '';
      const reason = error instanceof GmailWebhookError ? error.reason : 'gmail_processing_failed:' + stage + code;
      console.warn(JSON.stringify({ event: 'gmail_delivery_failure', stage, ...diagnostic, attempts: job.attempts }));
      if (isRevoked(error)) {
        this.accessTokens.delete(job.id);
        await this.db.query("UPDATE mailboxes SET state='reconnect',sync_lease=NULL WHERE id=$1 AND generation=$2 AND state='active'",
          [job.id, job.generation]);
        logGmailDelivery('reconnect', 'gmail_access_revoked', job.attempts, startedAt);
      } else if (error instanceof GoogleError && error.status === 404) {
        await this.closeDelivery(job, attemptId, 'skipped');
        logGmailDelivery('skipped', 'gmail_message_missing', job.attempts, startedAt);
      } else if ((error instanceof GmailWebhookError && error.terminal) || job.attempts >= maxGmailDeliveryAttempts) {
        await this.closeDelivery(job, attemptId, 'error', reason);
        logGmailDelivery(error instanceof GmailWebhookError && error.terminal ? 'error' : 'retry_exhausted',
          reason, job.attempts, startedAt);
      } else {
        const delay = gmailDeliveryRetryDelay(job.attempts, !!job.reprocess_id);
        await this.db.query('UPDATE gmail_deliveries SET due_at=now()+make_interval(secs=>$3::double precision),webhook_accepted_at=NULL,' +
          'last_error=$4,last_error_at=clock_timestamp() ' +
          'WHERE id=$1 AND attempt_id=$2 AND completed_at IS NULL AND retry_requested_at IS NULL',
          [job.delivery_id, attemptId, delay, reason]);
        logGmailDelivery('retry_scheduled', reason, job.attempts, startedAt);
      }
    }
    return true;
  }

  private reserveClassifier(deliveryId: string, attemptId: string) {
    return this.db.transaction(async client => {
      // Ollama serves one bounded request at a time. The database lease survives process restarts
      // and coordinates every worker; waiting for capacity must not consume delivery attempts.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mailgasto-gmail-classifier-slot',0))");
      const occupied = await client.query(
        'SELECT 1 FROM gmail_deliveries d JOIN mailboxes m ON m.id=d.mailbox_id ' +
        'WHERE d.id<>$1 AND d.completed_at IS NULL AND d.webhook_accepted_at IS NOT NULL ' +
        "AND d.retry_requested_at IS NULL AND d.due_at>now() AND m.state='active' AND m.generation=d.generation LIMIT 1",
        [deliveryId],
      );
      if (occupied.rowCount) {
        await client.query(
          "UPDATE gmail_deliveries SET attempts=GREATEST(attempts-1,0),due_at=now()+interval '30 seconds'," +
          'attempt_id=NULL,received_at=NULL,authenticated=NULL,forwarded=NULL,webhook_accepted_at=NULL,retry_requested_at=NULL ' +
          'WHERE id=$1 AND attempt_id=$2 AND completed_at IS NULL', [deliveryId, attemptId],
        );
        return false;
      }
      const reserved = await client.query(
        "UPDATE gmail_deliveries SET webhook_accepted_at=clock_timestamp(),due_at=now()+interval '3 minutes' " +
        'WHERE id=$1 AND attempt_id=$2 AND completed_at IS NULL AND retry_requested_at IS NULL', [deliveryId, attemptId],
      );
      return !!reserved.rowCount;
    });
  }

  private async deliverToN8n(url: string, body: object) {
    const signal = AbortSignal.timeout(8000);
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', 'X-MailGasto-Agent': this.config.N8N_AGENT_KEY },
      body: JSON.stringify(body),
    }).catch(() => { throw new GmailWebhookError(signal.aborted ? 'webhook_timeout' : 'webhook_unavailable'); });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 202) return;
    if ([400, 413, 415, 422].includes(response.status)) throw new GmailWebhookError('contract_rejected', true);
    if ([401, 403].includes(response.status)) throw new GmailWebhookError('webhook_auth_rejected');
    throw new GmailWebhookError('webhook_unavailable');
  }

  private closeDelivery(job: Job, attemptId: string, outcome: 'error' | 'skipped', reason?: string) {
    return this.db.transaction(async client => {
      if (outcome === 'error') await client.query(
        "UPDATE gmail_deliveries SET last_error=$3,last_error_at=clock_timestamp(),due_at=now()+interval '6 hours' " +
        'WHERE id=$1 AND attempt_id=$2 AND completed_at IS NULL',
        [job.delivery_id, attemptId, reason ?? 'gmail_processing_failed'],
      );
      await finishGmailDelivery(client, job.delivery_id, attemptId, outcome);
    });
  }

  private async accessToken(mailbox: Mailbox): Promise<string> {
    const cached = this.accessTokens.get(mailbox.id);
    if (cached?.generation === mailbox.generation) {
      const access = await cached.access;
      if (access.expiresAt > Date.now()) return access.token;
      if (this.accessTokens.get(mailbox.id) !== cached) return this.accessToken(mailbox);
    }
    const access = this.exchange({
      grant_type: 'refresh_token', refresh_token: decrypt(mailbox.secret!, this.config.encryptionKey),
    }).then(tokens => ({
      token: tokens.access_token,
      expiresAt: Date.now() + Math.max(0, (tokens.expires_in ?? 0) - 60) * 1000,
    })).catch(error => {
      if (this.accessTokens.get(mailbox.id)?.access === access) this.accessTokens.delete(mailbox.id);
      throw error;
    });
    this.accessTokens.set(mailbox.id, { generation: mailbox.generation, access });
    return (await access).token;
  }

  private async find(accountId: string, id: string) {
    const { rows: [mailbox] } = await this.db.query<Mailbox>('SELECT * FROM mailboxes WHERE id=$1 AND account_id=$2', [id, accountId]);
    if (!mailbox) throw new NotFoundException('Buzón no encontrado.');
    return mailbox;
  }

  private request<T>(path: string, access: string) {
    return google<T>(gmailRoot + path, { headers: { Authorization: 'Bearer ' + access } });
  }

  private exchange(values: Record<string, string>) {
    return google<Tokens>(tokenUrl, {
      method: 'POST',
      body: new URLSearchParams({ ...values, client_id: this.config.GOOGLE_CLIENT_ID!, client_secret: this.config.GOOGLE_CLIENT_SECRET! }),
    });
  }

  private redirectUri(mobile: boolean) {
    return this.config.origin + '/v1/' + (mobile ? 'mobile/' : '') + 'mailboxes/gmail/callback';
  }

  private requireOAuth() {
    if (!this.config.GOOGLE_CLIENT_ID || !this.config.GOOGLE_CLIENT_SECRET) {
      throw new ServiceUnavailableException('La conexión OAuth de Gmail aún no está configurada.');
    }
  }
}
