import { randomUUID } from "node:crypto";
import { FieldPath, FieldValue, Firestore, type Query, type Transaction } from "@google-cloud/firestore";
import {
  AuditEvent, Challenge, DailyUsage, Flag, Permit, Reservation, SessionRecord, Spare, WorkOrder,
  effectivePermitStatus, spareAvailable,
  type IsolationAck, type ReserveRequest, type ResetOutcome, TxnOutcome,
} from "./models.js";
import { identityKey } from "./net.js";
import { deadline, describeError, Serial, systemClock, warn, type Clock } from "./util.js";

export interface Repository {
  ping(): Promise<boolean>;
  getSpare(code: string): Promise<Spare | undefined>;
  listSpares(): Promise<Spare[]>;
  getSession(id: string): Promise<SessionRecord | undefined>;
  saveSession(session: SessionRecord): Promise<void>;
  updateSession(id: string, fields: Partial<SessionRecord>): Promise<void>;
  putIsolationAck(id: string, ack: IsolationAck): Promise<void>;
  listSessions(limit?: number): Promise<SessionRecord[]>;
  listStaleDemoSessions(before: Date): Promise<SessionRecord[]>;
  putChallenge(challenge: Challenge): Promise<void>;
  getChallenge(session: string, id: string): Promise<Challenge | undefined>;
  listChallenges(session: string): Promise<Challenge[]>;
  appendEvents(session: string, events: AuditEvent[]): Promise<void>;
  listEvents(session: string, after?: number, limit?: number): Promise<AuditEvent[]>;
  reserve(request: ReserveRequest, signal?: AbortSignal): Promise<TxnOutcome>;
  releaseReservations(session: string): Promise<number>;
  resetDemo(baseline: Spare[]): Promise<ResetOutcome>;
  getWorkOrder(id: string): Promise<WorkOrder | undefined>;
  raiseFlag(flag: Flag): Promise<void>;
  listFlags(): Promise<Flag[]>;
  ackFlag(id: string): Promise<Flag | undefined>;
  usage(day: string): Promise<DailyUsage>;
  addUsage(day: string, minutes: number, spend: number, sessions?: number): Promise<DailyUsage>;
  /**
   * Count one session start for `identity` (a user id or a client address) in the UTC hour `hour`.
   * Returns false, and counts nothing, once `limit` starts have been admitted. Shared by every instance.
   */
  admitIdentity(hour: string, identity: string, limit: number, now: Date): Promise<boolean>;
}

export interface Permits {
  getActive(asset: string, scope: string, now: Date): Promise<Permit | undefined>;
  get(asset: string, scope: string, now: Date): Promise<Permit | undefined>;
  issue(asset: string, issuer: string, key: string, ttlMs: number, scope?: string): Promise<Permit>;
  revoke(asset: string, by: string, scope?: string): Promise<Permit | undefined>;
  revokeAll(): Promise<number>;
}

function reservationRecords(request: ReserveRequest, spare: Spare, orderNo: string) {
  const r = request;
  const order = WorkOrder.parse({
    wo_no: orderNo, idempotency_key: r.key, session_id: r.session_id, asset_id: r.asset_id,
    part_code: r.part_code, demo: r.demo, fault_summary_en: r.fault_summary_en,
    evidence: r.evidence, created_at: r.now,
  });
  const reservation = Reservation.parse({
    key: r.key, part_code: r.part_code, wo_no: orderNo, session_id: r.session_id, created_at: r.now,
  });
  const ledger = {part_code: r.part_code, on_hand: spare.on_hand, reserved_before: spare.reserved,
    reserved_after: spare.reserved + 1, key: r.key};
  const events: AuditEvent[] = [
    {session_id: r.session_id, seq: r.ledger_seq, ts: r.now, type: "ledger.updated", data: ledger},
    {session_id: r.session_id, seq: r.order_seq, ts: r.now, type: "work_order.created",
      data: {wo_no: orderNo, part_code: r.part_code, bin: spare.bin, key: r.key}},
  ];
  const outcome = TxnOutcome.parse({
    status: "created", work_order_no: orderNo, bin: spare.bin, remaining_available: spareAvailable(spare) - 1,
    on_hand: spare.on_hand, reserved_before: spare.reserved, reserved_after: spare.reserved + 1,
  });
  return {order, reservation, events, outcome};
}

const clone = <T>(value: T): T => structuredClone(value);
const permitId = (asset: string, scope: string) => `${asset}__${scope}`;
/** Supervisor screens poll this list, and the database bills per document read. */
const flagsShown = 100;
const eventOrder = (a: AuditEvent, b: AuditEvent) => a.seq - b.seq;
const counterId = (now: Date) => `work_orders_${now.getUTCFullYear()}`;
const numberOrder = (now: Date, sequence: number) => `WO-${now.getUTCFullYear()}-${String(sequence).padStart(5,"0")}`;
const exists = (id: string, spare?: Spare) => TxnOutcome.parse({status: "already_exists", work_order_no: id,
  bin: spare?.bin, remaining_available: spare && spareAvailable(spare)});
const unavailable = (spare?: Spare) => spare ? TxnOutcome.parse({
  status: "out_of_stock", bin: spare.bin, remaining_available: 0,
}) : TxnOutcome.parse({status: "not_found"});

export class MemoryRepository implements Repository {
  private spares: Map<string, Spare>;
  private sessions = new Map<string, SessionRecord>();
  private challenges = new Map<string, Challenge>();
  private events = new Map<string, Map<number, AuditEvent>>();
  private orders = new Map<string, WorkOrder>();
  private reservations = new Map<string, Reservation>();
  private keys = new Map<string, string>();
  private counters = new Map<string, number>();
  private flags = new Map<string, Flag>();
  private totals = new Map<string, DailyUsage>();
  private admitted = new Map<string, number>();
  private admittedHour = "";

  constructor(baseline: Spare[]) { this.spares = new Map(baseline.map((s) => [s.part_code, clone(s)])); }
  async ping() { return true; }
  async getSpare(code: string) { return clone(this.spares.get(code)); }
  async listSpares() { return clone([...this.spares.values()]); }
  async getSession(id: string) { return clone(this.sessions.get(id)); }
  async saveSession(session: SessionRecord) { this.sessions.set(session.session_id, clone(session)); }
  async updateSession(id: string, fields: Partial<SessionRecord>) {
    const record = this.sessions.get(id);
    if (!record) throw new Error("Unknown session");
    Object.assign(record, clone(fields));
  }
  async putIsolationAck(id: string, ack: IsolationAck) {
    const record = this.sessions.get(id);
    if (!record) throw new Error("Unknown session");
    record.isolation[ack.asset_id] = clone(ack);
  }
  async listSessions(limit = 50) {
    return clone([...this.sessions.values()].sort((a,b) => +b.started_at - +a.started_at).slice(0,limit));
  }
  async listStaleDemoSessions(before: Date) {
    return clone([...this.sessions.values()].filter((row) => row.demo && row.status !== "ended" && row.last_seen_at < before));
  }
  async putChallenge(challenge: Challenge) { this.challenges.set(`${challenge.session_id}/${challenge.challenge_id}`, clone(challenge)); }
  async getChallenge(session: string, id: string) { return clone(this.challenges.get(`${session}/${id}`)); }
  async listChallenges(session: string) { return clone([...this.challenges.values()].filter((c) => c.session_id === session)); }
  private eventMap(session: string) {
    let rows = this.events.get(session);
    if (!rows) this.events.set(session, rows = new Map());
    return rows;
  }
  private insertEvents(session: string, events: AuditEvent[]) {
    const rows = this.eventMap(session);
    if (events.some((event) => rows.has(event.seq)) || new Set(events.map((event) => event.seq)).size !== events.length) {
      throw new Error("Audit event already exists");
    }
    for (const event of events) rows.set(event.seq, clone(event));
  }
  async appendEvents(session: string, events: AuditEvent[]) { this.insertEvents(session, events); }
  async listEvents(session: string, after = 0, limit = 500) {
    return clone([...this.eventMap(session).values()].filter((e) => e.seq > after).sort(eventOrder).slice(0,limit));
  }
  async reserve(request: ReserveRequest, signal?: AbortSignal) {
    // All reads and writes in this memory transaction run in one event-loop turn.
    signal?.throwIfAborted();
    const prior = this.keys.get(request.key);
    if (prior) return exists(prior, this.spares.get(this.orders.get(prior)!.part_code));
    const spare = this.spares.get(request.part_code);
    if (!spare || spareAvailable(spare) < 1) return unavailable(spare);
    const key = counterId(request.now);
    const sequence = (this.counters.get(key) ?? 0) + 1;
    const id = numberOrder(request.now, sequence);
    const {order, reservation, events, outcome} = reservationRecords(request, spare, id);
    this.insertEvents(request.session_id, events);
    this.counters.set(key, sequence);
    spare.reserved++;
    this.orders.set(id, order);
    this.reservations.set(request.key, reservation);
    this.keys.set(request.key, id);
    return outcome;
  }
  async releaseReservations(session: string) {
    const active = [...this.reservations.values()].filter((r) => r.session_id === session && r.status === "ACTIVE");
    for (const r of active) {
      const spare = this.spares.get(r.part_code);
      if (spare) spare.reserved = Math.max(spare.reserved - r.qty, 0);
      r.status = "RELEASED";
      const order = this.orders.get(r.wo_no);
      if (order) order.status = "VOIDED";
    }
    return active.length;
  }
  async resetDemo(baseline: Spare[]) {
    const orders = [...this.orders.values()].filter((order) => order.demo && order.status === "OPEN");
    const keep = new Map(baseline.map((s) => [s.part_code, clone(s)]));
    const release: Reservation[] = [];
    for (const r of this.reservations.values()) {
      if (r.status !== "ACTIVE") continue;
      if (this.orders.get(r.wo_no)?.demo) release.push(r);
      else {
        const spare = keep.get(r.part_code);
        if (!spare || spareAvailable(spare) < r.qty) throw new Error("Reset would oversubscribe the spare ledger");
        spare.reserved += r.qty;
      }
    }
    this.spares = keep;
    for (const order of orders) order.status = "VOIDED";
    for (const reservation of release) reservation.status = "RELEASED";
    return {spares: baseline.length, permits_revoked: 0, work_orders_voided: orders.length};
  }
  async getWorkOrder(id: string) { return clone(this.orders.get(id)); }
  async raiseFlag(flag: Flag) { this.flags.set(flag.flag_id, clone(flag)); }
  async listFlags() { return clone([...this.flags.values()].sort((a,b) => +a.created_at - +b.created_at).slice(-flagsShown)); }
  async ackFlag(id: string) {
    const flag = this.flags.get(id);
    if (flag) flag.status = "acked";
    return clone(flag);
  }
  async usage(day: string) { return clone(this.totals.get(day)) ?? DailyUsage.parse({date: day}); }
  async addUsage(day: string, minutes: number, spend: number, sessions = 0) {
    const usage = this.totals.get(day) ?? DailyUsage.parse({date: day});
    usage.audio_minutes += minutes;
    usage.spend_usd += spend;
    usage.sessions_started += sessions;
    this.totals.set(day, usage);
    return clone(usage);
  }
  async admitIdentity(hour: string, identity: string, limit: number, _now: Date) {
    if (hour !== this.admittedHour) { this.admitted.clear(); this.admittedHour = hour; }
    const key = `${hour}_${identityKey(identity)}`;
    const count = this.admitted.get(key) ?? 0;
    if (count >= limit) return false;
    this.admitted.set(key, count + 1);
    return true;
  }
}

function permitRecord(asset: string, issuer: string, key: string, ttlMs: number, scope: string,
  number: string, clock: Clock): Permit {
  const now = clock.now();
  return Permit.parse({asset_id: asset, scope, status: "ACTIVE", permit_no: number, issued_by: issuer,
    loto_key_no: key, issued_at: now, expires_at: new Date(+now + ttlMs)});
}
abstract class ScopedPermits implements Permits {
  protected abstract read(asset: string, scope: string): Promise<Permit | undefined>;
  abstract issue(asset: string, issuer: string, key: string, ttlMs: number, scope?: string): Promise<Permit>;
  abstract revoke(asset: string, by: string, scope?: string): Promise<Permit | undefined>;
  abstract revokeAll(): Promise<number>;
  async getActive(asset: string, scope: string, now: Date) {
    for (const candidate of new Set([scope, "plant"])) {
      const permit = await this.read(asset, candidate);
      if (permit && effectivePermitStatus(permit, now) === "ACTIVE") return permit;
    }
    return undefined;
  }
  async get(asset: string, scope: string, now: Date) {
    const permit = await this.read(asset, scope) ?? (scope === "plant" ? undefined : await this.read(asset, "plant"));
    return permit && {...permit, status: effectivePermitStatus(permit, now)};
  }
}
export class MemoryPermits extends ScopedPermits {
  private readonly permits = new Map<string, Permit>();
  private next = 0;
  constructor(private readonly clock: Clock = systemClock) { super(); }
  protected override async read(asset: string, scope: string) { return clone(this.permits.get(`${asset}/${scope}`)); }
  override async issue(asset: string, issuer: string, key: string, ttlMs: number, scope = "plant") {
    const number = `PTW-${String(++this.next).padStart(4,"0")}`;
    const permit = permitRecord(asset, issuer, key, ttlMs, scope, number, this.clock);
    this.permits.set(`${asset}/${scope}`, permit);
    return clone(permit);
  }
  override async revoke(asset: string, _by: string, scope = "plant") {
    const permit = this.permits.get(`${asset}/${scope}`);
    if (permit) permit.status = "REVOKED";
    return clone(permit);
  }
  override async revokeAll() {
    const active = [...this.permits.values()].filter((permit) => permit.status === "ACTIVE");
    for (const permit of active) permit.status = "REVOKED";
    return active.length;
  }
}

type Schema<T> = { parse(value: unknown): T };
/** Session and challenge documents expire this long after their last activity (a Firestore TTL policy deletes them). */
const retention = (from: Date) => new Date(+from + 30 * 86_400_000);

export class FirestoreRepository implements Repository {
  private readonly lanes = Array.from({ length: 64 }, () => new Serial());
  constructor(readonly db: Firestore, private readonly timeout = 800) {}

  private doc(collection: string, id: string) { return this.db.collection(collection).doc(id); }
  private session(id: string) { return this.doc("sessions", id); }
  private async get<T>(path: FirebaseFirestore.DocumentReference, schema: Schema<T>) {
    const snap = await deadline(path.get(), this.timeout);
    return snap.exists ? schema.parse(snap.data()) : undefined;
  }
  private async list<T>(query: Query, schema: Schema<T>) {
    return (await deadline(query.get(), this.timeout)).docs.map((item) => schema.parse(item.data()));
  }
  async ping() { await deadline(this.db.collection("spares").limit(1).get(), this.timeout); return true; }
  getSpare(code: string) { return this.get(this.doc("spares",code), Spare); }
  listSpares() { return this.list(this.db.collection("spares"), Spare); }
  getSession(id: string) { return this.get(this.session(id), SessionRecord); }
  async saveSession(record: SessionRecord) { await this.session(record.session_id).set({...record, expire_at: retention(record.last_seen_at)}); }
  async updateSession(id: string, fields: Partial<SessionRecord>) {
    if (!Object.keys(fields).length) {
      if (!await this.getSession(id)) throw new Error("Unknown session");
      return;
    }
    // Every heartbeat, disconnect and end pushes the expiry forward, so only sessions nobody touched for a month go.
    const touched = fields.last_seen_at ?? fields.ended_at;
    await this.session(id).update(touched ? {...fields, expire_at: retention(touched)} : fields);
  }
  async putIsolationAck(id: string, ack: IsolationAck) {
    await this.session(id).update(new FieldPath("isolation", ack.asset_id), ack);
  }
  listSessions(limit = 50) { return this.list(this.db.collection("sessions").orderBy("started_at","desc").limit(limit), SessionRecord); }
  /**
   * Live or disconnected demo sessions nobody has touched since `before`, oldest batch first. Bounded to 100 per call
   * (the next sweep takes the rest) and needs the composite index in infra/terraform. A document that no longer matches
   * the schema is skipped with a warning instead of stopping the sweep.
   */
  async listStaleDemoSessions(before: Date) {
    const snap = await deadline(this.db.collection("sessions").where("demo","==",true)
      .where("status","in",["prepared","live","disconnected"]).where("last_seen_at","<",before).limit(100).get(), this.timeout * 4);
    return snap.docs.flatMap((doc) => {
      const parsed = SessionRecord.safeParse(doc.data());
      if (parsed.success) return [parsed.data];
      warn("[repository] skipped a malformed session document", {session_id: doc.id, ...describeError(parsed.error)});
      return [];
    });
  }
  async putChallenge(challenge: Challenge) {
    await this.session(challenge.session_id).collection("challenges").doc(challenge.challenge_id)
      .set({...challenge, expire_at: retention(challenge.created_at)});
  }
  getChallenge(session: string, id: string) {
    return this.get(this.session(session).collection("challenges").doc(id), Challenge);
  }
  listChallenges(session: string) {
    return this.list(this.session(session).collection("challenges").orderBy("created_at"), Challenge);
  }
  private eventRow(event: AuditEvent) {
    return {...event, expire_at: new Date(+event.ts + 30 * 86400_000)};
  }
  private eventRef(event: AuditEvent) {
    return this.session(event.session_id).collection("events").doc(String(event.seq).padStart(10,"0"));
  }
  async appendEvents(_session: string, events: AuditEvent[]) {
    for (let offset = 0; offset < events.length; offset += 500) {
      const batch = this.db.batch();
      for (const e of events.slice(offset, offset+500)) batch.create(this.eventRef(e), this.eventRow(e));
      await batch.commit();
    }
  }
  listEvents(session: string, after = 0, limit = 500) {
    return this.list(this.session(session).collection("events").orderBy(FieldPath.documentId())
      .startAfter(String(after).padStart(10,"0")).limit(limit), AuditEvent);
  }
  async reserve(r: ReserveRequest, signal?: AbortSignal) {
    const lane = [...r.part_code].reduce((sum,char) => sum + char.charCodeAt(0), 0) % this.lanes.length;
    return this.lanes[lane].run(async () => {
      signal?.throwIfAborted();
      return this.db.runTransaction(async (tx) => {
        signal?.throwIfAborted();
        const key = this.doc("idempotency",r.key);
        const spareRef = this.doc("spares",r.part_code);
        const counter = this.doc("counters",counterId(r.now));
        const permitRefs = (r.permit_scopes ?? []).map((scope) => this.doc("permits",permitId(r.asset_id,scope)));
        const [previous, spareDoc, sequenceDoc, ...permitDocs] = await tx.getAll(key,spareRef,counter,...permitRefs);
        const spare = spareDoc.exists ? Spare.parse(spareDoc.data()) : undefined;
        if (previous.exists) return exists(String(previous.get("wo_no")), spare);
        // Read inside the transaction, so a revoke cannot slip in between the check and the write.
        if (permitRefs.length && !permitDocs.some((doc) => doc.exists &&
          effectivePermitStatus(Permit.parse(doc.data()), r.now) === "ACTIVE")) return TxnOutcome.parse({status: "permit_inactive"});
        if (!spare || spareAvailable(spare) < 1) return unavailable(spare);
        const sequence = Number(sequenceDoc.get("value") ?? 0) + 1;
        const id = numberOrder(r.now, sequence);
        const {order, reservation, events, outcome} = reservationRecords(r, spare, id);
        signal?.throwIfAborted();
        tx.update(spareRef,{reserved: spare.reserved+1, updated_at: r.now});
        tx.set(counter,{value:sequence});
        tx.create(this.doc("work_orders",id),order);
        tx.create(this.doc("reservations",r.key),reservation);
        tx.create(key,{key:r.key, wo_no:id, created_at:r.now});
        for (const item of events) tx.create(this.eventRef(item),this.eventRow(item));
        return outcome;
      });
    });
  }

  async releaseReservations(session: string) {
    return this.db.runTransaction(async (tx) => {
      const active = (await tx.get(this.db.collection("reservations").where("session_id","==",session))).docs
        .map((doc) => Reservation.parse(doc.data())).filter((r) => r.status === "ACTIVE");
      const counts = this.countReservations(active);
      for (const [code, qty] of counts) {
        const ref = this.doc("spares",code);
        const record = Spare.parse((await tx.get(ref)).data());
        counts.set(code, record.reserved - qty);
        if (record.reserved < qty) throw new Error("Reservation and spare ledger disagree");
      }
      for (const [code,reserved] of counts) tx.update(this.doc("spares",code),{reserved});
      for (const reservation of active) this.release(tx, reservation);
      return active.length;
    });
  }
  private countReservations(reservations: Reservation[]) {
    const counts = new Map<string,number>();
    for (const r of reservations) counts.set(r.part_code,(counts.get(r.part_code) ?? 0)+r.qty);
    return counts;
  }
  private release(tx: Transaction, reservation: Reservation) {
    tx.update(this.doc("reservations",reservation.key),{status:"RELEASED"});
    tx.update(this.doc("work_orders",reservation.wo_no),{status:"VOIDED"});
  }
  async resetDemo(baseline: Spare[]) {
    return this.db.runTransaction(async (tx) => {
      const demo = (await tx.get(this.db.collection("work_orders").where("demo","==",true))).docs
        .filter((doc) => doc.get("status") === "OPEN");
      const ids = new Set(demo.map((doc) => doc.id));
      const active = (await tx.get(this.db.collection("reservations").where("status","==","ACTIVE"))).docs
        .map((doc) => Reservation.parse(doc.data()));
      const retained = this.countReservations(active.filter((r) => !ids.has(r.wo_no)));
      for (const r of active) if (ids.has(r.wo_no)) tx.update(this.doc("reservations",r.key),{status:"RELEASED"});
      for (const spare of baseline) {
        const reserved = spare.reserved + (retained.get(spare.part_code) ?? 0);
        if (reserved > spare.on_hand) throw new Error("Reset would oversubscribe the spare ledger");
        tx.set(this.doc("spares",spare.part_code),{...spare,reserved});
      }
      for (const doc of demo) tx.update(doc.ref,{status:"VOIDED"});
      return {spares: baseline.length, permits_revoked: 0, work_orders_voided: demo.length};
    });
  }
  getWorkOrder(id: string) { return this.get(this.doc("work_orders",id),WorkOrder); }
  async raiseFlag(flag: Flag) { await this.doc("flags",flag.flag_id).create(flag); }
  async listFlags() {
    // Newest first from the store so the limit keeps the recent ones; returned oldest first.
    return (await this.list(this.db.collection("flags").orderBy("created_at","desc").limit(flagsShown), Flag)).reverse();
  }
  async ackFlag(id: string) {
    const ref = this.doc("flags",id);
    const flag = await this.get(ref,Flag);
    if (!flag) return undefined;
    await ref.update({status:"acked"});
    return Flag.parse({...flag,status:"acked"});
  }
  async usage(day: string) { return await this.get(this.doc("usage",day),DailyUsage) ?? DailyUsage.parse({date:day}); }
  async addUsage(day: string, minutes: number, spend: number, sessions = 0) {
    await this.doc("usage",day).set({date:day, audio_minutes:FieldValue.increment(minutes),
      spend_usd:FieldValue.increment(spend), sessions_started:FieldValue.increment(sessions)}, {merge:true});
    return this.usage(day);
  }
  async admitIdentity(hour: string, identity: string, limit: number, now: Date) {
    const ref = this.doc("ratelimits", `${hour}_${identityKey(identity)}`);
    return this.db.runTransaction(async (tx) => {
      const count = Number((await tx.get(ref)).get("count") ?? 0);
      if (count >= limit) return false;
      // The document expires through a TTL policy on expire_at, so old hours clean themselves up.
      tx.set(ref, {hour, count: count + 1, expire_at: new Date(+now + 2 * 3_600_000)});
      return true;
    });
  }
}

export class FirestorePermits extends ScopedPermits {
  constructor(private readonly db: Firestore, private readonly clock: Clock = systemClock,
    private readonly timeout = 800) { super(); }
  private ref(asset: string, scope: string) { return this.db.collection("permits").doc(permitId(asset,scope)); }
  protected override async read(asset: string, scope: string) {
    const snap = await deadline(this.ref(asset,scope).get(),this.timeout);
    return snap.exists ? Permit.parse(snap.data()) : undefined;
  }
  override async issue(asset: string, issuer: string, key: string, ttlMs: number, scope = "plant") {
    const number = "PTW-" + randomUUID().replaceAll("-","").slice(0,12).toUpperCase();
    const permit = permitRecord(asset,issuer,key,ttlMs,scope,number,this.clock);
    await this.ref(asset,scope).set(permit);
    return permit;
  }
  override async revoke(asset: string, by: string, scope = "plant") {
    return this.db.runTransaction(async (tx) => {
      const ref = this.ref(asset,scope);
      const snap = await tx.get(ref);
      if (!snap.exists) return undefined;
      tx.update(ref,{status:"REVOKED", revoked_by:by});
      return Permit.parse({...snap.data(),status:"REVOKED"});
    });
  }
  override async revokeAll() {
    return this.db.runTransaction(async (tx) => {
      const active = await tx.get(this.db.collection("permits").where("status","==","ACTIVE"));
      for (const row of active.docs) tx.update(row.ref,{status:"REVOKED"});
      return active.size;
    });
  }
}
