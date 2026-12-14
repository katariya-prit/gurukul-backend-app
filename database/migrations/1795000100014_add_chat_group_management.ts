import { BaseSchema } from '@adonisjs/lucid/schema'

export default class extends BaseSchema {
  async up() {
    await this.schema.raw(`
      ALTER TABLE groups
        ADD COLUMN IF NOT EXISTS admin_ids BIGINT[] NOT NULL DEFAULT '{}'::bigint[],
        ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{"add_members":"everyone","share_invite":"admins","approve_new":false,"send_messages":"everyone","send_history":"everyone","edit_settings":"everyone"}'::jsonb,
        ADD COLUMN IF NOT EXISTS avatar TEXT NULL,
        ADD COLUMN IF NOT EXISTS ttl_ms BIGINT NULL,
        ADD COLUMN IF NOT EXISTS ttl_since TIMESTAMPTZ NULL,
        ADD COLUMN IF NOT EXISTS advanced_privacy BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS invite_token VARCHAR(128) NULL,
        ADD COLUMN IF NOT EXISTS invite_created_by BIGINT NULL REFERENCES users(suid) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS invite_created_by_admin BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS creator_left BOOLEAN NOT NULL DEFAULT false;

      CREATE UNIQUE INDEX IF NOT EXISTS groups_invite_token_unique_idx
        ON groups (invite_token)
        WHERE invite_token IS NOT NULL;

      CREATE TABLE IF NOT EXISTS group_member_history (
        group_id INTEGER NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
        suid BIGINT NOT NULL REFERENCES users(suid) ON DELETE CASCADE,
        history_from TIMESTAMPTZ NOT NULL DEFAULT '-infinity'::timestamptz,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        left_at TIMESTAMPTZ NULL,
        PRIMARY KEY (group_id, suid)
      );

      ALTER TABLE group_member_history
        ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ NULL;

      CREATE INDEX IF NOT EXISTS group_member_history_suid_idx
        ON group_member_history (suid);

      CREATE TABLE IF NOT EXISTS group_join_requests (
        id BIGSERIAL PRIMARY KEY,
        group_id INTEGER NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
        suid BIGINT NOT NULL REFERENCES users(suid) ON DELETE CASCADE,
        status VARCHAR(16) NOT NULL DEFAULT 'pending',
        requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at TIMESTAMPTZ NULL,
        resolved_by BIGINT NULL REFERENCES users(suid) ON DELETE SET NULL,
        CONSTRAINT group_join_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
        UNIQUE (group_id, suid)
      );

      CREATE INDEX IF NOT EXISTS group_join_requests_pending_idx
        ON group_join_requests (group_id, requested_at)
        WHERE status = 'pending';

      CREATE TABLE IF NOT EXISTS chat_conversation_settings (
        conversation_id BIGINT PRIMARY KEY REFERENCES chat_conversations(id) ON DELETE CASCADE,
        ttl_ms BIGINT NULL,
        ttl_since TIMESTAMPTZ NULL,
        advanced_privacy BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      INSERT INTO group_member_history (group_id, suid, history_from, joined_at)
      SELECT g.group_id, members.suid, '-infinity'::timestamptz, COALESCE(g.created_at, NOW())
      FROM groups g
      CROSS JOIN LATERAL UNNEST(g.member_ids) AS members(suid)
      ON CONFLICT (group_id, suid) DO NOTHING;

      INSERT INTO group_member_history (group_id, suid, history_from, joined_at)
      SELECT g.group_id, g.created_by, '-infinity'::timestamptz, COALESCE(g.created_at, NOW())
      FROM groups g
      WHERE g.created_by IS NOT NULL AND NOT g.creator_left
      ON CONFLICT (group_id, suid) DO NOTHING;
    `)
  }

  async down() {
    throw new Error('Cannot roll back chat group management without deleting group data.')
  }
}
