import { randomUUID } from 'node:crypto'
import { mock } from 'node:test'
import hash from '@adonisjs/core/services/hash'
import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import testUtils from '@adonisjs/core/services/test_utils'
import transmit from '@adonisjs/transmit/services/main'
import User from '#models/user'

type CapturedBroadcast = {
  channel: string
  payload: Record<string, unknown>
}

const defaultSettings = {
  add_members: 'everyone',
  share_invite: 'admins',
  approve_new: false,
  send_messages: 'everyone',
  send_history: 'everyone',
  edit_settings: 'everyone',
}

async function createUser(roleCode: string): Promise<User> {
  const suffix = randomUUID()
  return User.create({
    name: `Chat groups ${suffix}`,
    username: `chat-groups-${suffix}`,
    password: await hash.make(`test-password-${suffix}`),
    roleCode,
    status: 'APPROVED',
  })
}

async function createGroup(creator: User, members: User[] = []): Promise<number> {
  const inserted = await db
    .table('groups')
    .insert({
      group_name: `Chat groups ${randomUUID()}`,
      member_ids: members.map((member) => String(member.suid)),
      created_by: creator.suid,
    })
    .returning('group_id')
  const groupId = Number(inserted[0].group_id)
  const suids = new Set([String(creator.suid), ...members.map((member) => String(member.suid))])
  for (const suid of suids) {
    await db.table('group_member_history').insert({
      group_id: groupId,
      suid,
      history_from: new Date(0),
      joined_at: new Date(),
    })
  }
  return groupId
}

async function updateSettings(groupId: number, values: Record<string, unknown>): Promise<void> {
  await db.rawQuery(
    `UPDATE groups SET settings = :settings::jsonb WHERE group_id = :groupId`,
    {
      groupId,
      settings: JSON.stringify({ ...defaultSettings, ...values }),
    }
  )
}

async function createGroupMessage(groupId: number, sender: User, body: string, createdAt: Date) {
  await db.table('group_messages').insert({
    group_id: groupId,
    sender_id: sender.suid,
    body,
    client_id: randomUUID(),
    created_at: createdAt,
  })
}

async function captureBroadcasts<T>(
  run: (broadcasts: CapturedBroadcast[]) => Promise<T>
): Promise<T> {
  const broadcasts: CapturedBroadcast[] = []
  mock.method(transmit, 'broadcast', async (channel: string, payload: unknown) => {
    broadcasts.push({ channel, payload: payload as Record<string, unknown> })
  })
  try {
    return await run(broadcasts)
  } finally {
    mock.restoreAll()
  }
}

test.group('Chat Groups API', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  test('enforces add, invite, send, upload, edit and admin-only setting rules', async ({
    client,
    assert,
  }) => {
    const admin = await createUser('USER')
    const member = await createUser('USER')
    const outsider = await createUser('USER')
    const student = await createUser('STUDENT')
    const added = await createUser('USER')
    const groupId = await createGroup(admin, [member, student])
    await updateSettings(groupId, {
      add_members: 'admins',
      share_invite: 'admins',
      send_messages: 'admins',
      edit_settings: 'admins',
    })

    for (const caller of [member, student, outsider]) {
      const add = await client
        .post(`/chat/groups/${groupId}/members`)
        .loginAs(caller)
        .json({ suids: [String(added.suid)] })
      add.assertStatus(403)

      const invite = await client.post(`/chat/groups/${groupId}/invite`).loginAs(caller).json({})
      invite.assertStatus(403)

      const message = await client
        .post(`/chat/group_${groupId}/messages`)
        .loginAs(caller)
        .json({ body: 'Denied message' })
      message.assertStatus(403)

      const typing = await client
        .post('/chat/typing')
        .loginAs(caller)
        .json({
          conv_key: `group_${groupId}`,
          to_suids: [String(admin.suid)],
          typing: true,
        })
      typing.assertStatus(403)

      const upload = await client
        .post('/chat/uploads/sign')
        .loginAs(caller)
        .json({
          kind: 'image',
          name: 'photo.png',
          size: 10,
          group_id: groupId,
        })
      upload.assertStatus(403)

      const details = await client
        .patch(`/chat/groups/${groupId}`)
        .loginAs(caller)
        .json({ name: 'Denied edit' })
      details.assertStatus(403)

      const settings = await client
        .patch(`/chat/groups/${groupId}/settings`)
        .loginAs(caller)
        .json({ send_messages: 'everyone' })
      settings.assertStatus(403)
    }

    const add = await client
      .post(`/chat/groups/${groupId}/members`)
      .loginAs(admin)
      .json({ suids: [String(added.suid)] })
    add.assertStatus(200)

    const invite = await client.post(`/chat/groups/${groupId}/invite`).loginAs(admin).json({})
    invite.assertStatus(200)
    assert.isString((invite.body() as { data: { token: string } }).data.token)

    const message = await client
      .post(`/chat/group_${groupId}/messages`)
      .loginAs(admin)
      .json({ body: 'Admin message' })
    message.assertStatus(200)

    const details = await client
      .patch(`/chat/groups/${groupId}`)
      .loginAs(admin)
      .json({ name: 'Updated group' })
    details.assertStatus(200)

    const settings = await client
      .patch(`/chat/groups/${groupId}/settings`)
      .loginAs(admin)
      .json({ send_messages: 'everyone' })
    settings.assertStatus(200)
    assert.equal(
      (settings.body() as { data: { settings: { send_messages: string } } }).data.settings
        .send_messages,
      'everyone'
    )
  })

  test('prevents students from adding members or sharing links even when everyone is allowed', async ({
    client,
  }) => {
    const creator = await createUser('USER')
    const member = await createUser('USER')
    const student = await createUser('STUDENT')
    const added = await createUser('USER')
    const groupId = await createGroup(creator, [member, student])
    await updateSettings(groupId, { add_members: 'everyone', share_invite: 'everyone' })

    const studentAdd = await client
      .post(`/chat/groups/${groupId}/members`)
      .loginAs(student)
      .json({ suids: [String(added.suid)] })
    studentAdd.assertStatus(403)

    const studentInvite = await client
      .post(`/chat/groups/${groupId}/invite`)
      .loginAs(student)
      .json({})
    studentInvite.assertStatus(403)

    const memberAdd = await client
      .post(`/chat/groups/${groupId}/members`)
      .loginAs(member)
      .json({ suids: [String(added.suid)] })
    memberAdd.assertStatus(200)

    const memberInvite = await client
      .post(`/chat/groups/${groupId}/invite`)
      .loginAs(member)
      .json({})
    memberInvite.assertStatus(200)
  })

  test('returns group settings and enforces admin-only management routes', async ({
    client,
    assert,
  }) => {
    const creator = await createUser('USER')
    const member = await createUser('USER')
    const student = await createUser('STUDENT')
    const outsider = await createUser('USER')
    const groupId = await createGroup(creator, [member, student])
    await updateSettings(groupId, { approve_new: true })

    const info = await client.get(`/chat/groups/${groupId}`).loginAs(member)
    info.assertStatus(200)
    const groupData = (info.body() as { data: Record<string, unknown> }).data
    assert.equal(groupData['my_role'], 'member')
    assert.equal(groupData['ttl_ms'], null)
    assert.deepEqual(groupData['settings'], { ...defaultSettings, approve_new: true })
    assert.deepEqual(groupData['can'], {
      add_members: true,
      share_invite: false,
      send_messages: true,
      edit_settings: true,
    })

    const outsiderInfo = await client.get(`/chat/groups/${groupId}`).loginAs(outsider)
    outsiderInfo.assertStatus(403)

    const invite = await client.post(`/chat/groups/${groupId}/invite`).loginAs(creator).json({})
    invite.assertStatus(200)
    const token = (invite.body() as { data: { token: string } }).data.token
    const join = await client
      .post(`/chat/invites/${token}/join`)
      .loginAs(outsider)
      .json({})
    join.assertStatus(200)

    const memberRequests = await client.get(`/chat/groups/${groupId}/requests`).loginAs(member)
    memberRequests.assertStatus(403)
    const memberPromote = await client
      .put(`/chat/groups/${groupId}/admins/${String(member.suid)}`)
      .loginAs(member)
      .json({ is_admin: true })
    memberPromote.assertStatus(403)
    const memberRemove = await client
      .delete(`/chat/groups/${groupId}/members/${String(student.suid)}`)
      .loginAs(member)
    memberRemove.assertStatus(403)
    const memberReset = await client.delete(`/chat/groups/${groupId}/invite`).loginAs(member)
    memberReset.assertStatus(403)

    const creatorRemove = await client
      .delete(`/chat/groups/${groupId}/members/${String(creator.suid)}`)
      .loginAs(creator)
    creatorRemove.assertStatus(403)

    const reject = await client
      .post(`/chat/groups/${groupId}/requests/${String(outsider.suid)}/reject`)
      .loginAs(creator)
      .json({})
    reject.assertStatus(200)
    const remainingRequests = await client
      .get(`/chat/groups/${groupId}/requests`)
      .loginAs(creator)
    remainingRequests.assertStatus(200)
    assert.deepEqual((remainingRequests.body() as { data: unknown[] }).data, [])
  })

  test('promotes the longest-standing member when the creator leaves and blocks creator access', async ({
    client,
    assert,
  }) => {
    const creator = await createUser('USER')
    const oldest = await createUser('USER')
    const newest = await createUser('USER')
    const outsider = await createUser('USER')
    const groupId = await createGroup(creator, [oldest, newest])
    await db
      .from('group_member_history')
      .where('group_id', groupId)
      .where('suid', String(oldest.suid))
      .update({ joined_at: new Date(Date.now() - 60_000) })

    await captureBroadcasts(async (broadcasts) => {
      const leave = await client.post(`/chat/groups/${groupId}/leave`).loginAs(creator).json({})
      leave.assertStatus(200)

      const eventChannels = broadcasts
        .filter((entry) => entry.payload['event'] === 'group.updated')
        .map((entry) => entry.channel)
      assert.include(eventChannels, `chat/${String(creator.suid)}`)
      assert.include(eventChannels, `chat/${String(oldest.suid)}`)
      assert.include(eventChannels, `chat/${String(newest.suid)}`)
      assert.notInclude(eventChannels, `chat/${String(outsider.suid)}`)
    })

    const groupResponse = await client.get(`/chat/groups/${groupId}`).loginAs(oldest)
    groupResponse.assertStatus(200)
    const groupData = (groupResponse.body() as { data: Record<string, unknown> }).data
    assert.equal(groupData['my_role'], 'admin')
    assert.include(groupData['admin_suids'] as string[], String(oldest.suid))

    const creatorGroup = await client.get(`/chat/groups/${groupId}`).loginAs(creator)
    creatorGroup.assertStatus(403)
    const creatorMessages = await client.get(`/chat/group_${groupId}/messages`).loginAs(creator)
    creatorMessages.assertStatus(403)

    const demote = await client
      .put(`/chat/groups/${groupId}/admins/${String(oldest.suid)}`)
      .loginAs(oldest)
      .json({ is_admin: false })
    demote.assertStatus(200)
    assert.include(
      (demote.body() as { data: { admin_suids: string[] } }).data.admin_suids,
      String(newest.suid)
    )

    await captureBroadcasts(async (broadcasts) => {
      const remove = await client
        .delete(`/chat/groups/${groupId}/members/${String(oldest.suid)}`)
        .loginAs(newest)
      remove.assertStatus(200)
      assert.isTrue(
        broadcasts.some(
          (broadcast) =>
            broadcast.channel === `chat/${String(oldest.suid)}` &&
            broadcast.payload['event'] === 'group.updated' &&
            broadcast.payload['reason'] === 'member_removed'
        )
      )
    })
    const removedMember = await client.get(`/chat/groups/${groupId}`).loginAs(oldest)
    removedMember.assertStatus(403)
  })

  test('applies invite approval and send_history rules to direct and approved joins', async ({
    client,
    assert,
  }) => {
    const creator = await createUser('USER')
    const member = await createUser('USER')
    const adminAdded = await createUser('USER')
    const directJoiner = await createUser('USER')
    const adminLinkJoiner = await createUser('USER')
    const approvedJoiner = await createUser('USER')
    const groupId = await createGroup(creator, [member])
    const oldMessageAt = new Date(Date.now() - 60_000)
    await createGroupMessage(groupId, creator, 'Old message', oldMessageAt)
    await updateSettings(groupId, { send_history: 'admins', share_invite: 'everyone' })

    const addAsAdmin = await client
      .post(`/chat/groups/${groupId}/members`)
      .loginAs(creator)
      .json({ suids: [String(adminAdded.suid)] })
    addAsAdmin.assertStatus(200)
    const addedHistory = await client
      .get(`/chat/group_${groupId}/messages`)
      .loginAs(adminAdded)
    addedHistory.assertStatus(200)
    assert.equal((addedHistory.body() as { data: Array<{ body: string }> }).data[0]?.body, 'Old message')

    const memberInvite = await client
      .post(`/chat/groups/${groupId}/invite`)
      .loginAs(member)
      .json({})
    memberInvite.assertStatus(200)
    const token = (memberInvite.body() as { data: { token: string } }).data.token
    const directJoin = await client
      .post(`/chat/invites/${token}/join`)
      .loginAs(directJoiner)
      .json({})
    directJoin.assertStatus(200)
    assert.deepEqual(
      (directJoin.body() as { data: { status: string } }).data.status,
      'joined'
    )
    const hiddenHistory = await client
      .get(`/chat/group_${groupId}/messages`)
      .loginAs(directJoiner)
    hiddenHistory.assertStatus(200)
    assert.deepEqual((hiddenHistory.body() as { data: unknown[] }).data, [])

    const resetInvite = await client
      .delete(`/chat/groups/${groupId}/invite`)
      .loginAs(creator)
    resetInvite.assertStatus(200)
    const adminInvite = await client
      .post(`/chat/groups/${groupId}/invite`)
      .loginAs(creator)
      .json({})
    adminInvite.assertStatus(200)
    const adminToken = (adminInvite.body() as { data: { token: string } }).data.token
    const adminJoin = await client
      .post(`/chat/invites/${adminToken}/join`)
      .loginAs(adminLinkJoiner)
      .json({})
    adminJoin.assertStatus(200)
    const adminHistory = await client
      .get(`/chat/group_${groupId}/messages`)
      .loginAs(adminLinkJoiner)
    adminHistory.assertStatus(200)
    assert.equal((adminHistory.body() as { data: Array<{ body: string }> }).data[0]?.body, 'Old message')

    await updateSettings(groupId, { approve_new: true })
    const pendingJoin = await client
      .post(`/chat/invites/${adminToken}/join`)
      .loginAs(approvedJoiner)
      .json({})
    pendingJoin.assertStatus(200)
    assert.equal((pendingJoin.body() as { data: { status: string } }).data.status, 'pending')

    const requests = await client.get(`/chat/groups/${groupId}/requests`).loginAs(creator)
    requests.assertStatus(200)
    assert.equal((requests.body() as { data: unknown[] }).data.length, 1)

    const approve = await client
      .post(`/chat/groups/${groupId}/requests/${String(approvedJoiner.suid)}/approve`)
      .loginAs(creator)
      .json({})
    approve.assertStatus(200)
    const visibleHistory = await client
      .get(`/chat/group_${groupId}/messages`)
      .loginAs(approvedJoiner)
    visibleHistory.assertStatus(200)
    assert.equal((visibleHistory.body() as { data: Array<{ body: string }> }).data[0]?.body, 'Old message')
  })

  test('hides expired group and DM messages and excludes expired DM previews', async ({
    client,
    assert,
  }) => {
    const creator = await createUser('USER')
    const member = await createUser('USER')
    const groupId = await createGroup(creator, [member])
    const now = Date.now()
    await updateSettings(groupId, { send_history: 'everyone' })
    await db.rawQuery(
      `UPDATE groups
       SET ttl_ms = 1000, ttl_since = :ttlSince
       WHERE group_id = :groupId`,
      { groupId, ttlSince: new Date(now - 20_000).toISOString() }
    )
    await createGroupMessage(groupId, creator, 'Before timer', new Date(now - 30_000))
    await createGroupMessage(groupId, creator, 'Expired group message', new Date(now - 5_000))
    await createGroupMessage(groupId, creator, 'Fresh group message', new Date())

    const groupMessages = await client
      .get(`/chat/group_${groupId}/messages`)
      .loginAs(member)
    groupMessages.assertStatus(200)
    const groupBodies = (groupMessages.body() as { data: Array<{ body: string }> }).data.map(
      (message) => message.body
    )
    assert.deepEqual(groupBodies, ['Before timer', 'Fresh group message'])

    const lowId = BigInt(String(creator.suid)) < BigInt(String(member.suid))
      ? String(creator.suid)
      : String(member.suid)
    const highId = lowId === String(creator.suid) ? String(member.suid) : String(creator.suid)
    const conversation = await db
      .table('chat_conversations')
      .insert({ user_low_id: lowId, user_high_id: highId })
      .returning('id')
    const conversationId = conversation[0].id
    await db.table('chat_messages').insert([
      {
        conversation_id: conversationId,
        sender_id: creator.suid,
        body: 'Before DM timer',
        client_id: randomUUID(),
        created_at: new Date(now - 30_000),
      },
      {
        conversation_id: conversationId,
        sender_id: creator.suid,
        body: 'Expired DM message',
        client_id: randomUUID(),
        created_at: new Date(now - 5_000),
      },
    ])
    await db.rawQuery(
      `UPDATE chat_conversations SET last_message_id = (
         SELECT id FROM chat_messages WHERE conversation_id = :conversationId ORDER BY id DESC LIMIT 1
       ), last_message_at = NOW(), last_message_preview = 'Expired DM message'
       WHERE id = :conversationId`,
      { conversationId }
    )
    await db.table('chat_conversation_settings').insert({
      conversation_id: conversationId,
      ttl_ms: 1000,
      ttl_since: new Date(now - 20_000),
      advanced_privacy: false,
    })

    const dmMessages = await client
      .get(`/chat/peer/${String(creator.suid)}/messages`)
      .loginAs(member)
    dmMessages.assertStatus(200)
    assert.deepEqual(
      (dmMessages.body() as { data: Array<{ body: string }> }).data.map((message) => message.body),
      ['Before DM timer']
    )

    const conversations = await client.get('/chat/conversations').loginAs(member)
    conversations.assertStatus(200)
    const dmConversation = (conversations.body() as {
      data: Array<{ last_message_preview: string }>
    }).data.find((item) => item.last_message_preview === 'Before DM timer')
    assert.isDefined(dmConversation)
  })

  test('allows only the two DM participants to change settings and broadcasts updates to both', async ({
    client,
    assert,
  }) => {
    const first = await createUser('USER')
    const second = await createUser('USER')
    const outsider = await createUser('USER')
    const lowId = BigInt(String(first.suid)) < BigInt(String(second.suid))
      ? String(first.suid)
      : String(second.suid)
    const highId = lowId === String(first.suid) ? String(second.suid) : String(first.suid)
    await db.table('chat_conversations').insert({ user_low_id: lowId, user_high_id: highId })

    const denied = await client
      .patch(`/chat/dm/${String(second.suid)}/settings`)
      .loginAs(outsider)
      .json({ ttl_ms: 10_000 })
    denied.assertStatus(404)

    await captureBroadcasts(async (broadcasts) => {
      const updated = await client
        .patch(`/chat/dm/${String(second.suid)}/settings`)
        .loginAs(first)
        .json({ ttl_ms: 10_000, advanced_privacy: true })
      updated.assertStatus(200)
      assert.deepEqual(
        broadcasts.map((broadcast) => broadcast.channel).sort(),
        [`chat/${String(first.suid)}`, `chat/${String(second.suid)}`].sort()
      )
      assert.isTrue(broadcasts.every((broadcast) => broadcast.payload['event'] === 'dm.settings.updated'))
      assert.deepEqual((updated.body() as { data: unknown }).data, {
        ttl_ms: 10_000,
        advanced_privacy: true,
      })
    })

    const settings = await client.get(`/chat/dm/${String(first.suid)}/settings`).loginAs(second)
    settings.assertStatus(200)
    assert.deepEqual((settings.body() as { data: unknown }).data, {
      ttl_ms: 10_000,
      advanced_privacy: true,
    })
  })

  test('keeps existing group management creates and updates synchronized', async ({
    client,
    assert,
  }) => {
    const superAdmin = await User.findByOrFail('username', 'super-admin')
    const first = await createUser('USER')
    const second = await createUser('USER')
    const create = await client
      .post('/groups/create')
      .loginAs(superAdmin)
      .json({
        group_name: `Managed group ${randomUUID()}`,
        member_ids: [Number(first.suid)],
      })
    create.assertStatus(201)
    const groupId = Number((create.body() as { data: { group_id: number } }).data.group_id)
    await db.rawQuery(
      `UPDATE groups SET admin_ids = :admins::bigint[] WHERE group_id = :groupId`,
      { groupId, admins: [String(first.suid)] }
    )

    await captureBroadcasts(async (broadcasts) => {
      const update = await client
        .put(`/groups/${groupId}`)
        .loginAs(superAdmin)
        .json({ member_ids: [Number(second.suid)] })
      update.assertStatus(200)
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      assert.isTrue(
        broadcasts.some(
          (broadcast) =>
            broadcast.channel === `chat/${String(first.suid)}` &&
            broadcast.payload['event'] === 'group.updated'
        )
      )
      assert.isTrue(
        broadcasts.some(
          (broadcast) =>
            broadcast.channel === `chat/${String(second.suid)}` &&
            broadcast.payload['event'] === 'group.updated'
        )
      )
    })

    const result = await db.rawQuery<{
      rows: Array<{ admin_ids: Array<number | string>; member_ids: Array<number | string> }>
    }>(`SELECT admin_ids, member_ids FROM groups WHERE group_id = :groupId`, { groupId })
    assert.deepEqual(result.rows[0]?.member_ids.map(String), [String(second.suid)])
    assert.deepEqual(result.rows[0]?.admin_ids.map(String), [])
  })
})
