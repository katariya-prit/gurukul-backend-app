# Chat API

All HTTP routes below are under `/chat` and use the existing `apiAuth` middleware. No `Users:view` permission is applied to chat routes. Errors use `success: false` and a readable `message`; role, membership, and group-setting checks are performed by the handlers.

The `chat/{suid}` and `notifications/{userId}` Transmit channels require authentication. A subscriber may subscribe only when the channel ID matches their authenticated user's `suid` or legacy `id`.

## HTTP routes

### Users and presence

| Method and path                | Request                                                                                             | Success response                                                                                                                           | Access                                                                                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /chat/users`              | None                                                                                                | `{ success: true, data: [{ suid, name, avatar, role_code }] }`; `avatar` may be `null`. Only approved users are included, ordered by name. | Any authenticated non-`STUDENT` user. `STUDENT` receives 403. Only the four listed user fields are selected and returned.                                            |
| `POST /chat/presence/ping`     | No body required. Clients call this every 30 seconds while the app is open.                         | `{ success: true }`                                                                                                                        | Any authenticated user. Updates that user's in-memory last-seen timestamp.                                                                                           |
| `GET /chat/presence`           | None                                                                                                | `{ success: true, data: { online: string[] } }`                                                                                            | Any authenticated user. Returns users pinged in the previous 70 seconds. `STUDENT` results are limited to users in any shared group, including that group's creator. |
| `GET /chat/users/lookup/:suid` | Path value is searched as a SUID or username when numeric, otherwise as a username or partial name. | `{ success: true, data: { suid, name, avatar, role_code } }`                                                                               | Any authenticated user. Only approved users can be returned.                                                                                                         |

### Chat attachments

Uploads go from the browser directly to Cloudinary. The backend signs upload parameters and never receives the file bytes.

| Method and path            | Request                                                                                                            | Success response                                                                                                                                                                 | Access                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /chat/uploads/config` | None                                                                                                               | `{ success: true, data: { limits: { image, video, audio, document }, extensions: { image, video, audio, document } } }`; limits are bytes. `Cache-Control: public, max-age=300`. | Any authenticated user. No database query.                                                                                                                     |
| `POST /chat/uploads/sign`  | `{ kind: "image" \| "video" \| "audio" \| "document", name: string, size: positive integer, group_id?: number }`; name max 200 chars. Include `group_id` for a group attachment. | `{ success: true, data: { upload_url, resource_type, api_key, fields: { timestamp, signature, folder, public_id, allowed_formats? } } }`. | Any authenticated user, including `STUDENT`. A group-scoped signature requires membership and permission to send group messages. Maximum 30 signing requests per user per minute. |

`fields` must be posted unchanged to `upload_url` with the file. `resource_type` belongs in the URL path and is not included in the signed fields. `allowed_formats` is included for image and video resources, not raw documents. Documents use `raw` and include the extension in `public_id`; videos and audio use `video`. Group uploads include `group_<id>` in the signed Cloudinary folder; a group message rejects an upload signed without that group scope.

The attachment request field accepted by DM and group message routes is:

```json
{
  "public_id": "gurukul/chat/123/image/uuid",
  "version": 1765000000,
  "signature": "Cloudinary response signature",
  "resource_type": "image",
  "format": "jpg",
  "bytes": 5000000,
  "width": 1280,
  "height": 720,
  "duration": 12.5,
  "original_filename": "photo.jpg"
}
```

`width`, `height`, `duration`, `format`, and `original_filename` are optional where applicable. The server verifies ownership and Cloudinary's response signature, derives kind/MIME/URL on the server, and does not trust a client-supplied URL or MIME. The public message attachment is `{ kind, url, name, mime, size, width?, height?, duration?, thumb_url? }`; images and videos include `thumb_url`. It does not expose Cloudinary `public_id`, version, or signature. For messages without an attachment it is `null`; deleted messages omit the field.

The backend validates the reported upload size against the configured limit, but does not independently inspect uploaded bytes. Because uploads bypass the backend, this size limit is not a hard server-enforced limit against a client that lies about upload metadata.

Default limits and extension allowlists:

| Kind     | Default max bytes | Allowed extensions                                               |
| -------- | ----------------: | ---------------------------------------------------------------- |
| image    |        20,971,520 | `jpg`, `jpeg`, `png`, `webp`, `gif`                              |
| document |        41,943,040 | `pdf`, `doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`, `txt`, `csv` |
| video    |       104,857,600 | `mp4`, `webm`, `mov`                                             |
| audio    |        10,485,760 | `mp3`, `m4a`, `aac`, `wav`, `ogg`                                |

Override defaults with `CHAT_MAX_IMAGE_BYTES`, `CHAT_MAX_DOCUMENT_BYTES`, `CHAT_MAX_VIDEO_BYTES`, and `CHAT_MAX_AUDIO_BYTES`.

### Group administration and settings

The chat group routes use the authenticated session user only. A member is listed in `groups.member_ids`, or is the creator while `creator_left` is false. A group admin is the active creator, a SUID in `admin_ids`, or a `SUPER_ADMIN`. `SUPER_ADMIN` always has group access. Non-member, non-admin users receive 403 where group access is required; missing groups/invites return 404 and invalid payloads return 422.

Default settings:

| Key              | Default   | Effect |
| ---------------- | --------- | ------ |
| `add_members`    | `everyone` | Group members can add other approved users; `admins` limits it to admins. `STUDENT` can never add members. |
| `share_invite`   | `admins` | Controls who can create/get a link. `STUDENT` can never share links. |
| `approve_new`    | `false` | When true, joining by link creates a pending request instead of membership. |
| `send_messages`  | `everyone` | Controls group messages, typing broadcasts, and group-scoped upload signatures. |
| `send_history`   | `everyone` | `everyone` shows prior messages to new members. With `admins`, admin-added or admin-approved members see prior messages; other additions start at their join time. |
| `edit_settings`  | `everyone` | Controls group name, description, avatar, disappearing-message TTL, and advanced-privacy edits. |

`ttl_ms` is a positive integer or `null` to disable expiry. Changing it to a positive value sets `ttl_since` to the change time; only messages created at or after `ttl_since` expire. `advanced_privacy` is stored and broadcast as a boolean; the contract does not define additional server-side privacy behavior for that flag.

| Method and path | Request | Success response | Access |
| --------------- | ------- | ---------------- | ------ |
| `GET /chat/groups/:id` | None | `{ success: true, data: { id, name, description, avatar_url, created_by, my_role, settings, ttl_ms, advanced_privacy, admin_suids, members: [{ suid, name, avatar, role_code, is_admin }], pending_count, can: { add_members, share_invite, send_messages, edit_settings } } }` | Member or `SUPER_ADMIN`. |
| `PATCH /chat/groups/:id` | `{ name?, description?, avatar?, ttl_ms?, advanced_privacy? }`. `avatar` is `null` to clear or uploaded Cloudinary response metadata matching `UploadedChatAttachment`; it must be an image signed for the authenticated user. | `{ success: true, data: <group object from GET /chat/groups/:id> }` | `edit_settings` policy or `SUPER_ADMIN`. |
| `PATCH /chat/groups/:id/settings` | Any non-empty subset of `{ add_members, share_invite, approve_new, send_messages, send_history, edit_settings }`. Values are `everyone`/`admins`, except `approve_new` is boolean. | `{ success: true, data: <group object> }` | Group admin or `SUPER_ADMIN`. |
| `PUT /chat/groups/:id/admins/:suid` | `{ is_admin: boolean }` | `{ success: true, data: <group object> }` | Group admin or `SUPER_ADMIN`. Target must be an approved member. The active creator cannot be demoted. Removing the last admin promotes the longest-standing other member; a group cannot be left without an admin. |
| `POST /chat/groups/:id/members` | `{ suids: string[] }`; unique SUIDs of approved users. | `{ success: true, data: <group object> }` | `add_members` policy or `SUPER_ADMIN`; students are always denied. |
| `DELETE /chat/groups/:id/members/:suid` | None | `{ success: true, data: <group object> }` | Group admin or `SUPER_ADMIN`. The active creator cannot be removed by another user. Removing the last admin promotes the longest-standing other member. |
| `POST /chat/groups/:id/leave` | None | `{ success: true, data: <group object> }` | Any member, including the creator. A creator leave sets `creator_left`; if needed, the longest-standing remaining member becomes admin. A group cannot be left without another member to promote. |
| `POST /chat/groups/:id/invite` | None | `{ success: true, data: { token } }` | `share_invite` policy or `SUPER_ADMIN`; students are always denied. Existing links are returned until reset. Tokens use 32 random bytes. |
| `DELETE /chat/groups/:id/invite` | None | `{ success: true, data: null }` | Group admin or `SUPER_ADMIN`; invalidates the current link. |
| `POST /chat/invites/:token/join` | None | `{ success: true, data: { status: "joined" \| "pending", group_id } }` | Authenticated approved user with a valid link. |
| `GET /chat/groups/:id/requests` | None | `{ success: true, data: [{ suid, name, avatar, role_code, requested_at }] }` | Group admin or `SUPER_ADMIN`; pending requests only. |
| `POST /chat/groups/:id/requests/:suid/approve` | None | `{ success: true, data: <group object> }` | Group admin or `SUPER_ADMIN`. Approval adds the member and grants prior history when `send_history` is `admins`. |
| `POST /chat/groups/:id/requests/:suid/reject` | None | `{ success: true, data: <group object> }` | Group admin or `SUPER_ADMIN`. |
| `GET /chat/dm/:suid/settings` | Peer SUID in path. | `{ success: true, data: { ttl_ms: number \| null, advanced_privacy: boolean } }` | Either participant in an existing direct conversation. |
| `PATCH /chat/dm/:suid/settings` | Non-empty subset of `{ ttl_ms: number \| null, advanced_privacy: boolean }`. | `{ success: true, data: { ttl_ms: number \| null, advanced_privacy: boolean } }` | Either participant in an existing direct conversation. |

Group history and disappearing-message expiry are applied when reading group messages and reacting to them. DM expiry is applied to direct message reads, unread counts, and conversation-list previews. Expired messages are hidden, not deleted.

### Contacts and blocks

| Method and path                    | Request                                                                                                 | Success response                                                                                                                                                     | Access                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /chat/contacts`               | None                                                                                                    | `{ success: true, data: [{ id, contact_id, nickname, name, avatar, role_code, conversation_id, last_message_preview, last_message_at, unread_count, created_at }] }` | Any authenticated user; returns only that user's saved contacts.                                                                 |
| `POST /chat/contacts`              | `{ user_id: string, nickname?: string }`; `user_id` must be numeric, nickname is at most 60 characters. | `{ success: true, message, data: { id, contact_id, nickname, name, avatar, role_code } }`                                                                            | Any authenticated user. Cannot save self; target must be approved. Existing contact is updated only when `nickname` is provided. |
| `PUT /chat/contacts/:contactId`    | `{ nickname?: string \| null }`; at most 60 characters.                                                 | `{ success: true, message: "Contact updated.", data: UserContact }`                                                                                                  | Any authenticated user; only the contact owner can update it.                                                                    |
| `DELETE /chat/contacts/:contactId` | None                                                                                                    | `{ success: true, message: "Contact removed." }`                                                                                                                     | Any authenticated user; only the contact owner can delete it.                                                                    |
| `GET /chat/blocks`                 | None                                                                                                    | `{ success: true, data: [{ id, user_id, name, avatar, created_at }] }`                                                                                               | Any authenticated user; returns blocks created by that user.                                                                     |
| `POST /chat/blocks`                | `{ user_id: string }`; numeric SUID.                                                                    | `{ success: true, message: "User blocked." }`                                                                                                                        | Any authenticated user. Cannot block self. Repeating an existing block is successful and does not create another row.            |
| `DELETE /chat/blocks/:userId`      | Target SUID in path.                                                                                    | `{ success: true, message: "User unblocked." }`                                                                                                                      | Any authenticated user; removes only a block created by that user.                                                               |

### Direct messages and read state

| Method and path                        | Request                                                                                                                                                              | Success response                                                                                                                                                                                                                                                                                                                                          | Access                                                                                                                                                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /chat/conversations`              | None                                                                                                                                                                 | `{ success: true, data: [{ id, other_user: { suid, name, avatar, role_code, nickname }, last_message_preview, last_message_at, unread_count, my_last_read_message_id, other_last_read_message_id }] }`                                                                                                                                                    | Any authenticated user; only their direct conversations with a non-expired message are returned. |
| `GET /chat/conversations/:id/messages` | Optional query: `before` (message ID), `limit` (default 30, maximum 100).                                                                                            | `{ success: true, data: [message] }`; results are newest first. Non-deleted messages include `attachment` (`null` when absent). Deleted messages are represented with an empty body and `deleted: true` and omit `attachment`.                                                                                                                            | Any authenticated participant of that direct conversation; a non-participant or missing conversation receives 404.                                                                                          |
| `GET /chat/peer/:peerId/messages`      | Peer SUID in path.                                                                                                                                                   | `{ success: true, data: [message], meta: { conversation_id, my_last_read_message_id, peer_last_read_message_id, peer_last_read_at } }`; non-deleted messages include `attachment` (`null` when absent). If no conversation exists, `data` is empty and `meta` is `null`. | Any authenticated user; reads only the direct conversation between the authenticated user and the path SUID, with expired messages hidden. |
| `POST /chat/peer/:peerId/read`         | `{ up_to_message_id: string }`; numeric message ID.                                                                                                                  | If advanced: `{ success: true, data: { changed: true, conversation_id, up_to_message_id, read_at } }`. If unchanged: `{ success: true, data: { changed: false } }`.                                                                                                                                                                                       | Any authenticated participant of the direct conversation. Peer SUID must be numeric and different from the current user's SUID.                                                                             |
| `POST /chat/conversations/:id/read`    | `{ up_to_message_id: string }`; numeric message ID.                                                                                                                  | `{ success: true }`                                                                                                                                                                                                                                                                                                                                       | Any authenticated participant of that direct conversation.                                                                                                                                                  |
| `POST /chat/messages`                  | `{ to_user_id: string, body?: string, client_id?: string, attachment?: UploadedChatAttachment }`; body max 2000 characters. At least body or attachment is required. | `{ success: true, data: { id, conversation_id, sender_id, body, client_id, deleted, created_at, attachment } }`                                                                                                                                                                                                                                           | Authenticated non-`STUDENT` user. Recipient must be approved, cannot be self, and must not be blocked in either direction. A valid UUID `client_id` is used for idempotency; otherwise a UUID is generated. |
| `DELETE /chat/messages/:id`            | Message ID in path.                                                                                                                                                  | `{ success: true, message: "Message deleted." }`                                                                                                                                                                                                                                                                                                          | Authenticated sender of the direct message only. Other users and missing messages receive 404.                                                                                                              |

### Conversation-key messages, typing, and reactions

`convKey` is `dm_<suid>__<suid>` for a direct conversation or `group_<id>` for a group.

| Method and path                | Request                                                                                                                                                                                                                                                          | Success response                                                                                                                                                                                                                                                          | Access                                                                                                                                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /chat/:convKey/messages`  | Conversation key in path. | For `dm_`, same response as `GET /chat/peer/:peerId/messages`. For `group_`, `{ success: true, data: [groupMessage] }`. | Direct participants only. For groups, an active member or `SUPER_ADMIN`; outsiders and a creator who has left receive 403. Group history cutoffs and expiry are applied. Unknown non-group/non-DM keys return `{ success: true, data: [] }`. |
| `POST /chat/:convKey/messages` | For `dm_`: `{ text?: string, body?: string, client_id?: string, attachment?: UploadedChatAttachment }`. For `group_`: same shape; at least body/text or attachment is required. Group attachments must have been signed with the matching `group_id`. | For `dm_`, same response as `POST /chat/messages`. For `group_`, `{ success: true, data: groupMessage }`. An unrecognized key returns `{ success: true }`. | Direct messages use the `POST /chat/messages` restrictions. Group messages require an active member and the `send_messages` policy, or `SUPER_ADMIN`. |
| `POST /chat/typing`            | `{ conv_key: string, to_suids: string[], typing: boolean }`; `conv_key` must match `group_<digits>` or `dm_...`, recipient list must contain 1–100 unique strings. | `{ success: true }` | For groups, sender must be an active member and pass `send_messages`; delivery targets are limited to active group members. For DMs, student sends, invalid peer combinations, and self-only recipient lists are accepted but not broadcast. |
| `PUT /chat/reactions`          | `{ conv_key: string, message_id?: string, client_id?: string, emoji?: string \| null }`; message ID numeric, at least one identifier required, emoji must be one emoji or null/empty to remove. | `{ success: true, data: { message_id, client_id, conv_key, reactions } }` | For DMs, non-`STUDENT` participants only, with an existing conversation/message and no block in either direction. For groups, an active member or `SUPER_ADMIN`; history-hidden and expired messages cannot be reacted to. |

Group `POST /chat/:convKey/messages` accepts `client_id` as supplied text (up to the database column's 120-character limit); unlike direct messages it does not validate or generate a UUID.

## Transmit payloads

The following are emitted on the authenticated users' `chat/{suid}` channels. Channel subscription is scoped to the subscriber's own user ID.

### `message.created`

Emitted after a direct message is stored: to the sender's channel and recipient's channel. Both payloads contain:

```json
{
  "event": "message.created",
  "conversation_id": "conversation-id",
  "peer_suid": "other-user-suid",
  "message": {
    "id": "message-id",
    "conversation_id": "conversation-id",
    "sender_id": "sender-suid",
    "body": "message text",
    "client_id": "client-id",
    "deleted": false,
    "created_at": "ISO-8601 timestamp",
    "attachment": {
      "kind": "image",
      "url": "https://res.cloudinary.com/example/image/upload/v1765000000/gurukul/chat/123/image/uuid.jpg",
      "name": "photo.jpg",
      "mime": "image/jpeg",
      "size": 5000000,
      "width": 1280,
      "height": 720,
      "thumb_url": "https://res.cloudinary.com/example/image/upload/c_limit,f_auto,q_auto,w_480/v1765000000/gurukul/chat/123/image/uuid.jpg"
    }
  }
}
```

For plain-text messages, `attachment` is `null`. For the recipient's channel only, the payload also contains:

```json
{
  "from_user": {
    "suid": "sender-suid",
    "name": "Sender name",
    "avatar": "avatar URL or null"
  }
}
```

### `group.message.created`

Emitted on each active member's `chat/{suid}` channel, including the sender if they are a participant. A creator who has left is excluded. `message` has the same fields as group messages returned by `GET /chat/:convKey/messages`, including `client_id` and `reactions`.

```json
{
  "event": "group.message.created",
  "group_id": 1,
  "group_name": "Group name",
  "message": {
    "id": "message-id",
    "group_id": 1,
    "conversation_id": "group_1",
    "sender_id": "sender-suid",
    "sender_suid": "sender-suid",
    "sender_name": "Sender name",
    "sender_avatar": "avatar URL or null",
    "body": "message text",
    "text": "message text",
    "client_id": "client-id",
    "created_at": "ISO-8601 timestamp",
    "time": "ISO-8601 timestamp",
    "deleted": false,
    "reactions": {},
    "attachment": {
      "kind": "image",
      "url": "https://res.cloudinary.com/example/image/upload/v1765000000/gurukul/chat/123/image/uuid.jpg",
      "name": "photo.jpg",
      "mime": "image/jpeg",
      "size": 5000000,
      "width": 1280,
      "height": 720,
      "thumb_url": "https://res.cloudinary.com/example/image/upload/c_limit,f_auto,q_auto,w_480/v1765000000/gurukul/chat/123/image/uuid.jpg"
    }
  },
  "from_user": {
    "suid": "sender-suid",
    "name": "Sender name",
    "avatar": "avatar URL or null"
  }
}
```

Each failed group message broadcast is logged; it does not fail the HTTP message request.

### `group.updated`

Emitted after group creation, details/settings/admin/member changes, invite creation/reset, join-request changes, and deletion. It is sent to the active members and, for removal or leave, the removed/left user so clients can reload the group.

```json
{
  "event": "group.updated",
  "group_id": 1,
  "reason": "member_removed"
}
```

`reason` is one of `created`, `details_updated`, `settings_updated`, `admins_updated`, `members_added`, `member_removed`, `member_left`, `invite_created`, `invite_reset`, `join_request_created`, `member_joined`, `join_request_approved`, `join_request_rejected`, `members_updated`, `management_updated`, or `deleted`.

### `dm.settings.updated`

Emitted to both direct-conversation participants after TTL or advanced-privacy settings change. Each recipient gets the other participant as `peer_suid`.

```json
{
  "event": "dm.settings.updated",
  "peer_suid": "other-user-suid",
  "ttl_ms": 60000,
  "advanced_privacy": true
}
```

### `typing`

Emitted to approved, eligible recipient channels, except recipients who have blocked the sender.

```json
{
  "event": "typing",
  "conv_key": "group_1 or dm_123__456",
  "typing": true,
  "from_user": {
    "suid": "sender-suid",
    "name": "Sender name",
    "avatar": "avatar URL or null"
  },
  "to_suids": ["recipient-suid"]
}
```

### `conversation.read`

Emitted when the read position advances. It is sent to the reader and, unless blocked, the peer. `peer_suid` is the other party's SUID for the recipient of each broadcast.

```json
{
  "event": "conversation.read",
  "conversation_id": "conversation-id",
  "conv_key": "dm_123__456",
  "reader_id": "reader-suid",
  "up_to_message_id": "message-id",
  "read_at": "ISO-8601 timestamp",
  "peer_suid": "other-user-suid"
}
```

### `message.deleted`

Emitted to both direct-conversation participants when its sender deletes a message.

```json
{
  "event": "message.deleted",
  "message_id": "message-id",
  "conversation_id": "conversation-id"
}
```

### `message.reaction`

Emitted to the direct conversation participants, or for groups to members, creator, caller, and all `SUPER_ADMIN` users.

```json
{
  "event": "message.reaction",
  "conv_key": "group_1 or dm_123__456",
  "kind": "group or dm",
  "message_id": "message-id",
  "client_id": "client-id or null",
  "user_suid": "reacting-user-suid",
  "emoji": "emoji or null",
  "reactions": {
    "user-suid": "emoji"
  },
  "from_user": {
    "suid": "reacting-user-suid",
    "name": "User name",
    "avatar": "avatar URL or null"
  },
  "group_id": 1,
  "peer_suid": "other-user-suid",
  "conversation_id": "conversation-id"
}
```

For a group payload, `group_id` is present and `peer_suid`/`conversation_id` are absent. For a DM payload, `peer_suid` and `conversation_id` are present and `group_id` is absent.

### Notification-channel payloads

Chat message handlers also broadcast notification objects, without an `event` property, on `notifications/{userId}`:

- Direct message: `{ id, type: "chat", title, message, link, is_read, created_at, data: { peer_id, conversation_id } }`
- Group message: `{ type: "group_chat", title, message, link, is_read, created_at, data: { group_id } }`

## Presence implementation

Presence uses an in-memory `Map` and removes entries older than 70 seconds on ping/read. Logout removes the authenticated user's entry. The backend does not schedule client pings; the caller must ping every 30 seconds while its app is open. This state is single-server-instance only; multiple instances require shared storage such as Redis. No database migration or table is used for presence.
