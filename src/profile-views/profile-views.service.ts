import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { ProfileView } from '../entities/profile-view.entity';
import { ConnectionsService } from '../connections/connections.service';
import { WakeService } from '../notifications/wake.service';

export const REPEAT_WINDOW_MS = 60_000; // same friend re-opening within 1 min is one view
export const RETENTION_MS = 48 * 3600_000; // rows older than this are deleted
export const MAX_LISTED = 3;
const PURGE_EVERY_MS = 3600_000;
const DEFAULT_WINDOW_MS = 24 * 3600_000;

@Injectable()
export class ProfileViewsService {
  private lastPurgeAt = 0;

  constructor(
    @InjectRepository(ProfileView)
    private readonly views: Repository<ProfileView>,
    private readonly connections: ConnectionsService,
    @Optional() private readonly wake?: WakeService,
  ) {}

  async recordView(viewerId: string, ownerId: string) {
    if (viewerId === ownerId) return { recorded: false, reason: 'self' };

    if (!(await this.connections.hasActiveConnection(viewerId, ownerId))) {
      throw new ForbiddenException('You are not connected to this user');
    }

    // A friend is looking right now: if the owner is on an iPhone, wake it so it sends
    // fresh steps / lock state. Fire-and-forget; never slows down or fails this request.
    void this.wake?.wakeForProfileView(ownerId);

    const now = Date.now();
    const last = await this.views.findOne({
      where: { viewerId, ownerId },
      order: { viewedAt: 'DESC' },
    });
    if (last && now - new Date(last.viewedAt).getTime() < REPEAT_WINDOW_MS) {
      return { recorded: false, reason: 'recent' };
    }

    await this.views.save(this.views.create({ viewerId, ownerId }));
    await this.purgeIfDue(now);
    return { recorded: true };
  }

  /** The owner's 3 most recent opens (one row per open, the same friend can repeat), newest first. */
  async listViewers(ownerId: string, sinceIso?: string) {
    const since = this.resolveSince(sinceIso, Date.now());
    const rows: any[] = await this.views.query(
      `SELECT v.viewer_id AS "viewerId", u.name AS "name", v.viewed_at AS "viewedAt"
         FROM profile_views v
         JOIN users u ON u.id = v.viewer_id
        WHERE v.owner_id = $1 AND v.viewed_at >= $2
          AND EXISTS (
            SELECT 1 FROM connections c
             WHERE c.status = 'active'
               AND ((c.user_a_id = v.viewer_id AND c.user_b_id = v.owner_id)
                 OR (c.user_a_id = v.owner_id AND c.user_b_id = v.viewer_id)))
          -- fail closed, like isConnected(): no row of the pair may disagree
          AND NOT EXISTS (
            SELECT 1 FROM connections x
             WHERE x.status IS DISTINCT FROM 'active'
               AND ((x.user_a_id = v.viewer_id AND x.user_b_id = v.owner_id)
                 OR (x.user_a_id = v.owner_id AND x.user_b_id = v.viewer_id)))
        ORDER BY v.viewed_at DESC
        LIMIT 3`,
      [ownerId, since],
    );
    return rows.slice(0, MAX_LISTED).map((r) => ({
      viewerId: r.viewerId,
      name: r.name,
      viewedAt: new Date(r.viewedAt).toISOString(),
    }));
  }

  private resolveSince(sinceIso: string | undefined, now: number): Date {
    let t = sinceIso ? Date.parse(sinceIso) : NaN;
    if (Number.isNaN(t)) t = now - DEFAULT_WINDOW_MS;
    t = Math.min(Math.max(t, now - RETENTION_MS), now);
    return new Date(t);
  }

  private async purgeIfDue(now: number) {
    if (now - this.lastPurgeAt < PURGE_EVERY_MS) return;
    this.lastPurgeAt = now;
    await this.views.delete({ viewedAt: LessThan(new Date(now - RETENTION_MS)) });
  }
}
