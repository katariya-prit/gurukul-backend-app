import { randomUUID } from 'node:crypto'
import { mock } from 'node:test'
import hash from '@adonisjs/core/services/hash'
import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import testUtils from '@adonisjs/core/services/test_utils'
import transmit from '@adonisjs/transmit/services/main'
import User from '#models/user'
import { getOnlineSuids, pingPresence, removePresence } from '#services/chat_presence_service'

type GroupMessageBroadcast = {
  channel: string
  payload: Record<string, unknown>
}

async function createUser(roleCode: string, status = 'APPROVED'): Promise<User> {
  const suffix = randomUUID()
  return User.create({
    name: `Chat API ${suffix}`,
    username: `chat-api-${suffix}`,
    password: await hash.make(`test-password-${suffix}`),
    roleCode,
    status,
  })
}

async function createGroup(createdBy: User, memberIds: User[]): Promise<number> {
  const inserted = await db
    .table('groups')
    .insert({
      group_name: `Chat API ${randomUUID()}`,
      member_ids: memberIds.map((user) => String(user.suid)),
      created_by: createdBy.suid,
    })
    .returning('group_id')

  return Number(inserted[0].group_id)
}

test.group('Chat Users and Presence API', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  test('lists approved users with only public chat fields', async ({ client, assert }) => {
    const baseUser = await User.query()
      .where('status', 'APPROVED')
      .whereNot('role_code', 'STUDENT')
      .whereNot('role_code', 'SUPER_ADMIN')
      .first()
    if (!baseUser) throw new Error('An approved non-student user is required for this test')

    const approved = await createUser(baseUser.roleCode, 'APPROVED')
    const pending = await createUser(baseUser.roleCode, 'PENDING')
    const response = await client.get('/chat/users').loginAs(baseUser)

    response.assertStatus(200)
    const body = response.body() as {
      success: boolean
      data: Array<Record<string, unknown>>
    }
    assert.isTrue(body.success)
    const approvedRow = body.data.find((user) => user['suid'] === String(approved.suid))
    assert.isDefined(approvedRow)
    assert.notInclude(
      body.data.map((user) => user['suid']),
      String(pending.suid)
    )
    assert.deepEqual(Object.keys(approvedRow!).sort(), ['avatar', 'name', 'role_code', 'suid'])
    assert.deepEqual(
      body.data.map((user) => user['name']),
      [...body.data.map((user) => user['name'])].sort((first, second) =>
        String(first).localeCompare(String(second))
      )
    )
  })

  test('rejects students and guests from the all-users list', async ({ client }) => {
    const student = await User.query()
      .where('status', 'APPROVED')
      .where('role_code', 'STUDENT')
      .first()
    if (!student) throw new Error('An approved student is required for this test')

    const studentResponse = await client.get('/chat/users').loginAs(student)
    studentResponse.assertStatus(403)

    const guestResponse = await client.get('/chat/users')
    guestResponse.assertStatus(401)
  })

  test('allows group members and creators to read group messages but denies outsiders', async ({
    client,
    assert,
  }) => {
    const baseUser = await User.query()
      .where('status', 'APPROVED')
      .whereNot('role_code', 'STUDENT')
      .whereNot('role_code', 'SUPER_ADMIN')
      .first()
    if (!baseUser) throw new Error('An approved non-student user is required for this test')
    const member = await createUser(baseUser.roleCode)
    const creator = await createUser(baseUser.roleCode)
    const outsider = await createUser(baseUser.roleCode)
    const groupId = await createGroup(creator, [member])
    const clientId = randomUUID()
    await db.table('group_messages').insert({
      group_id: groupId,
      sender_id: member.suid,
      body: 'Group access test',
      client_id: clientId,
    })

    const outsiderResponse = await client.get(`/chat/group_${groupId}/messages`).loginAs(outsider)
    outsiderResponse.assertStatus(403)

    const memberResponse = await client.get(`/chat/group_${groupId}/messages`).loginAs(member)
    memberResponse.assertStatus(200)
    const memberMessages = memberResponse.body() as {
      data: Array<Record<string, unknown>>
    }
    assert.equal(memberMessages.data[0]?.['client_id'], clientId)

    const creatorResponse = await client.get(`/chat/group_${groupId}/messages`).loginAs(creator)
    creatorResponse.assertStatus(200)
    const outsiderPost = await client
      .post(`/chat/group_${groupId}/messages`)
      .loginAs(outsider)
      .json({ body: 'Unauthorized message' })
    outsiderPost.assertStatus(403)

    const creatorPost = await client
      .post(`/chat/group_${groupId}/messages`)
      .loginAs(creator)
      .json({ body: 'Creator message' })
    creatorPost.assertStatus(200)

    const sentBroadcasts: GroupMessageBroadcast[] = []
    mock.method(transmit, 'broadcast', async (channel: string, payload: unknown) => {
      if (channel.startsWith('chat/')) {
        sentBroadcasts.push({
          channel,
          payload: payload as Record<string, unknown>,
        })
        if (channel === `chat/${String(creator.suid)}`) {
          throw new Error('Simulated Transmit failure')
        }
      }
    })

    try {
      const postResponse = await client
        .post(`/chat/group_${groupId}/messages`)
        .loginAs(member)
        .json({ body: 'Broadcast test', client_id: randomUUID() })

      postResponse.assertStatus(200)
      const groupBroadcasts = sentBroadcasts.filter((entry) => entry.channel.startsWith('chat/'))
      assert.deepEqual(
        groupBroadcasts.map((entry) => entry.channel).sort(),
        [`chat/${String(creator.suid)}`, `chat/${String(member.suid)}`].sort()
      )
      const payload = groupBroadcasts.find(
        (entry) => entry.channel === `chat/${String(member.suid)}`
      )?.payload
      const broadcastMessage = payload?.['message'] as Record<string, unknown>
      assert.equal(
        broadcastMessage['client_id'],
        (
          postResponse.body() as {
            data: Record<string, unknown>
          }
        ).data['client_id']
      )
      assert.deepEqual(
        Object.keys(broadcastMessage).sort(),
        Object.keys(memberMessages.data[0]!).sort()
      )
    } finally {
      mock.restoreAll()
    }
  })

  test('presence returns recent users and limits student results to shared groups', async ({
    client,
    assert,
  }) => {
    const studentTemplate = await User.query()
      .where('status', 'APPROVED')
      .where('role_code', 'STUDENT')
      .first()
    const regularTemplate = await User.query()
      .where('status', 'APPROVED')
      .whereNot('role_code', 'STUDENT')
      .whereNot('role_code', 'SUPER_ADMIN')
      .first()
    if (!studentTemplate || !regularTemplate) {
      throw new Error('Approved student and non-student accounts are required for this test')
    }

    const student = await createUser(studentTemplate.roleCode)
    const peer = await createUser(regularTemplate.roleCode)
    const outsider = await createUser(regularTemplate.roleCode)
    await createGroup(peer, [student, peer])

    try {
      for (const user of [student, peer, outsider]) {
        const pingResponse = await client.post('/chat/presence/ping').loginAs(user).json({})
        pingResponse.assertStatus(200)
        assert.deepEqual(pingResponse.body(), { success: true })
      }

      const studentResponse = await client.get('/chat/presence').loginAs(student)
      studentResponse.assertStatus(200)
      const studentOnline = (studentResponse.body() as { data: { online: string[] } }).data.online
      assert.include(studentOnline, String(student.suid))
      assert.include(studentOnline, String(peer.suid))
      assert.notInclude(studentOnline, String(outsider.suid))

      removePresence(String(outsider.suid))
      const regularResponse = await client.get('/chat/presence').loginAs(peer)
      regularResponse.assertStatus(200)
      const regularOnline = (regularResponse.body() as { data: { online: string[] } }).data.online
      assert.notInclude(regularOnline, String(outsider.suid))
    } finally {
      for (const user of [student, peer, outsider]) {
        removePresence(String(user.suid))
      }
    }
  })

  test('presence expires users after 70 seconds without another ping', ({ assert }) => {
    let now = Date.now()
    const suid = `presence-${randomUUID()}`
    mock.method(Date, 'now', () => now)

    try {
      pingPresence(suid)
      assert.include(getOnlineSuids(), suid)

      now += 70_001
      assert.notInclude(getOnlineSuids(), suid)
    } finally {
      removePresence(suid)
      mock.restoreAll()
    }
  })
})
