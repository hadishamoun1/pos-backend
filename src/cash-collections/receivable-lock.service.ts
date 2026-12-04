// src/cash-collections/receivable-lock.service.ts
//
// Only one browser tab at a time may be in Cash Collections → "Create
// Receivable". The tab that takes the lock gets a token; it sends a
// heartbeat every 15s while the form is open and releases the lock when it
// saves, cancels or fails. If the heartbeats stop (tab closed, connection
// lost) the lock frees itself after LOCK_TTL_MS. The same user in another
// tab is blocked too — the lock belongs to the tab, not the user.
//
// Kept in memory: there's one backend process, and a lock only needs to live
// as long as someone's form is open (a restart simply frees it).
import { ConflictException, Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { randomUUID } from "crypto";
import { CashCollectionsGateway } from "./cash-collections.gateway";

const LOCK_TTL_MS = 45_000;
const SWEEP_EVERY_MS = 10_000;

type Lock = {
  token: string;
  userId: number;
  username: string;
  since: Date;
  lastSeen: number;
};

export type ReceivableLockStatus = {
  locked: boolean;
  lockedBy: string | null;
  lockedByUserId: number | null;
  since: string | null;
};

@Injectable()
export class ReceivableLockService implements OnModuleInit, OnModuleDestroy {
  private lock: Lock | null = null;
  private sweeper: NodeJS.Timeout | null = null;

  constructor(private readonly gateway: CashCollectionsGateway) {}

  onModuleInit() {
    // Frees an abandoned lock even if nobody asks about it, so other users'
    // pages unlock live.
    this.sweeper = setInterval(() => this.expireIfStale(), SWEEP_EVERY_MS);
  }

  onModuleDestroy() {
    if (this.sweeper) clearInterval(this.sweeper);
  }

  status(): ReceivableLockStatus {
    this.expireIfStale();
    return this.toStatus();
  }

  acquire(user: { userId: number; username: string }) {
    this.expireIfStale();
    if (this.lock) {
      const sameUser = Number(this.lock.userId) === Number(user.userId);
      // The page adds "since HH:MM" from lock.since in the user's own time
      // zone — the server clock is UTC.
      throw new ConflictException({
        message: sameUser
          ? "You are already creating receivables in another tab. Finish or close it first."
          : `${this.lock.username} is currently creating receivables. Please wait until they finish.`,
        sameUser,
        lock: this.toStatus(),
      });
    }
    this.lock = {
      token: randomUUID(),
      userId: Number(user.userId),
      username: user.username || "Another user",
      since: new Date(),
      lastSeen: Date.now(),
    };
    this.broadcast();
    return { token: this.lock.token, ttlSeconds: LOCK_TTL_MS / 1000 };
  }

  heartbeat(token: string) {
    this.expireIfStale();
    if (!this.lock || this.lock.token !== token) {
      throw new ConflictException({
        message: "Your Create Receivable session expired (no connection for a while). Please start again.",
        lock: this.toStatus(),
      });
    }
    this.lock.lastSeen = Date.now();
    return { ok: true };
  }

  // Idempotent: releasing a lock you no longer hold is fine.
  release(token: string) {
    if (this.lock && token && this.lock.token === token) {
      this.lock = null;
      this.broadcast();
    }
    return { ok: true };
  }

  private expireIfStale() {
    if (this.lock && Date.now() - this.lock.lastSeen > LOCK_TTL_MS) {
      this.lock = null;
      this.broadcast();
    }
  }

  private toStatus(): ReceivableLockStatus {
    return {
      locked: !!this.lock,
      lockedBy: this.lock?.username ?? null,
      lockedByUserId: this.lock?.userId ?? null,
      since: this.lock ? this.lock.since.toISOString() : null,
    };
  }

  private broadcast() {
    this.gateway.server?.emit("cashCollections:receivableLock", this.toStatus());
  }
}
